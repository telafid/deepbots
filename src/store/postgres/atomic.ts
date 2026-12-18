import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { NotPendingError } from "../errors.ts";
import type { AtomicOps, AuditDraft } from "../port.ts";
import { claimKey, eventClaimKey, type Approval, type AuditEntry, type Run } from "../types.ts";
import { LostRace, one, q, tx, type Queryable } from "./sql.ts";
import {
  appendAudit, deleteGrants, getAutomation, getRun, insertClaim, insertGrants, recordResult, recordStatus,
  toApproval, toAutomation, toRun,
} from "./rows.ts";

/** A login `state` is valid for ten minutes. */
const OAUTH_STATE_TTL_MS = 600_000;

const iso = (at?: number): string => (at === undefined ? new Date() : new Date(at)).toISOString();

/**
 * The Postgres atomic operations. Each one is a single transaction on its own pool client, with
 * its audit rows first: a failing audit insert aborts the transaction, so nothing else is written.
 *
 * Lock rule per operation (spec, "regra de trava"):
 * - conditional UPDATE (… WHERE status = … RETURNING): finishRun, pauseForApproval, decideAndResume, expireAndFinishRuns,
 *   sweepInterrupted, claimSlot and advanceSlot (compare-and-set of next_run_at), skipSlots with a key,
 *   finishAutomationRun;
 * - row lock (SELECT … FOR UPDATE): settleAutomationRun (the automation run, then the automation),
 *   and sweepInterrupted locks the run before its conditional UPDATE;
 * - transaction advisory lock: receiveEvent (per automation, for the busy check), skills.propose;
 * - plain inserts with no race to decide: startRun, the grant/deny/scope writes.
 * A conditional write that changed no row throws `LostRace`, which rolls the audit rows back.
 */
export function createAtomicOps(pool: Pool): AtomicOps {
  const write = (c: Queryable, d: AuditDraft, at?: number): Promise<number> => appendAudit(c, { ...d, ts: iso(at) });
  const notPending = (id: string) => new NotPendingError(`approval ${id} is not pending`);
  /** Compare-and-set of next_run_at. Returns whether it moved. */
  const moveNextRun = async (c: PoolClient, id: string, expected: number | null, next: number | null): Promise<boolean> =>
    (await q(c, "UPDATE automations SET next_run_at = $1 WHERE id = $2 AND next_run_at IS NOT DISTINCT FROM $3::bigint RETURNING id",
      [next, id, expected])).length > 0;
  /** Conditional end of a run: only from `running` or `waiting_approval`. */
  const finishOpenRun = async (c: PoolClient, runId: string, status: string, error: string | null): Promise<boolean> =>
    (await q(c,
      "UPDATE runs SET status = $1, finished_at = $2, error = $3 WHERE id = $4 AND status IN ('running', 'waiting_approval') RETURNING id",
      [status, iso(), error, runId])).length > 0;

  return {
    startRun: (r, a) => tx(pool, async (c) => {
      await write(c, a);
      const row = await one(c,
        "INSERT INTO runs (id, bot_id, thread_id, initiator, status, started_at) VALUES ($1,$2,$3,$4, 'running', $5) RETURNING *",
        [r.id, r.botId, r.threadId, r.initiator, iso()]);
      return toRun(row!);
    }),

    finishRun: (runId, status, error, a) => tx(pool, async (c) => {
      await write(c, a);
      if (!(await finishOpenRun(c, runId, status, error))) throw new LostRace(false); // rolls the audit row back
      return true;
    }),

    pauseForApproval: (runId, a, au) => tx(pool, async (c) => {
      // Both rows carry the approval id, which only exists here.
      const id = randomUUID();
      await write(c, { ...au.requested, reason: id });
      await write(c, { ...au.runEnd, reason: id });
      // Conditional, and first: it holds the run's row lock until the approval commits with it.
      const moved = await q(c, "UPDATE runs SET status = 'waiting_approval' WHERE id = $1 AND status = 'running' RETURNING id", [runId]);
      if (moved.length === 0) throw new LostRace<Approval | undefined>(undefined); // closed meanwhile (swept): rolls the audit rows back
      const row = await one(c,
        "INSERT INTO approvals (id, run_id, bot_id, tool, args_json, status, created_at) VALUES ($1,$2,$3,$4,$5, 'pending', $6) RETURNING *",
        [id, runId, a.botId, a.tool, JSON.stringify(a.args ?? null), iso()]);
      return toApproval(row!);
    }),

    decideAndResume: (approvalId, decision, by, au) => tx(pool, async (c) => {
      await write(c, au.decision);
      await write(c, au.runStart);
      // The conditional UPDATE decides the winner; a concurrent decision waits on the row lock,
      // then finds the row no longer pending, and its rollback drops the rows above.
      const won = await one<{ run_id: string }>(c,
        "UPDATE approvals SET status = $1, decided_at = $2, decided_by = $3 WHERE id = $4 AND status = 'pending' RETURNING run_id",
        [decision, iso(), by, approvalId]);
      if (!won) throw notPending(approvalId);
      // Only a waiting run resumes; one closed meanwhile loses like a decided approval (rollback).
      const resumed = await q(c, "UPDATE runs SET status = 'running' WHERE id = $1 AND status = 'waiting_approval' RETURNING id", [won.run_id]);
      if (resumed.length === 0) throw notPending(approvalId);
    }),

    expireAndFinishRuns: (cutoffIso, auditFor) => tx(pool, async (c) => {
      // One conditional UPDATE: an approval decided meanwhile no longer matches and is skipped.
      const rows = await q(c,
        `UPDATE approvals SET status = 'expired', decided_at = $1, decided_by = 'system'
          WHERE status = 'pending' AND created_at < $2 RETURNING *`,
        [iso(), cutoffIso]);
      const expired = rows.map(toApproval)
        .sort((x, y) => (x.createdAt < y.createdAt ? -1 : x.createdAt > y.createdAt ? 1 : x.id < y.id ? -1 : 1));
      for (const a of expired) {
        for (const d of auditFor(a, await getRun(c, a.runId))) await write(c, d);
        await q(c, "UPDATE runs SET status = 'expired', finished_at = $1, error = NULL WHERE id = $2", [iso(), a.runId]);
      }
      return expired;
    }),

    sweepInterrupted: async (reason) => {
      // Mirrors recovery.ts: running runs, and waiting runs with no pending approval. One run per transaction.
      const stale = `(status = 'running' OR (status = 'waiting_approval'
        AND NOT EXISTS (SELECT 1 FROM approvals p WHERE p.run_id = runs.id AND p.status = 'pending')))`;
      const candidates = (await q(pool, `SELECT * FROM runs WHERE ${stale} ORDER BY started_at, created_seq`)).map(toRun);
      const swept: Run[] = [];
      for (const r of candidates) {
        const done = await tx(pool, async (c): Promise<Run | undefined> => {
          // Row lock first: a pauseForApproval that holds the run commits its approval before we
          // go on, and the UPDATE below (a new snapshot under READ COMMITTED) then sees it pending.
          await q(c, "SELECT 1 FROM runs WHERE id = $1 FOR UPDATE", [r.id]);
          await write(c, {
            botId: r.botId, runId: r.id, actor: "operator", initiator: r.initiator as AuditEntry["initiator"],
            kind: "run_end", decision: "error", reason,
          });
          const row = await one(c,
            `UPDATE runs SET status = 'error', finished_at = $1, error = $2 WHERE id = $3 AND ${stale} RETURNING *`,
            [iso(), reason, r.id]);
          if (!row) throw new LostRace(undefined); // closed meanwhile: not ours to sweep
          return toRun(row);
        });
        if (done) swept.push(done);
      }
      return swept;
    },

    claimSlot: (automationId, scheduledFor, expectedNextRunAt, nextRunAt, au) => tx(pool, async (c) => {
      for (const d of au?.rows ?? []) await write(c, d, au!.at);
      // Compare-and-set; next_run_at moves even when the minute is already held.
      if (!(await moveNextRun(c, automationId, expectedNextRunAt, nextRunAt))) throw new LostRace(null); // rolls the audit rows back
      const key = claimKey(automationId, scheduledFor);
      return (await insertClaim(c, automationId, key, scheduledFor, "slot")) ? key : null;
    }),

    advanceSlot: (automationId, expectedNextRunAt, nextRunAt, au, at, opts = {}) => tx(pool, async (c) => {
      for (const d of au) await write(c, d, at);
      if (!(await moveNextRun(c, automationId, expectedNextRunAt, nextRunAt))) throw new LostRace(false); // rolls the audit rows back
      if (opts.skipped) await recordStatus(c, automationId, "skipped", at);
      if (opts.disable) await q(c, "UPDATE automations SET enabled = false WHERE id = $1", [automationId]);
      return true;
    }),

    skipSlots: (_automationId, a, at, key) => tx(pool, async (c) => {
      await write(c, a, at);
      if (key === undefined) return;
      const closed = await q(c,
        "UPDATE automation_runs SET status = 'skipped', finished_at = $1 WHERE claim_key = $2 AND status = 'claimed' RETURNING id",
        [iso(), key]);
      if (closed.length === 0) throw new LostRace(undefined); // no skip, so no audit row
    }),

    finishAutomationRun: (key, status, runId, a, at) => tx(pool, async (c) => {
      await write(c, a, at);
      const closed = await q(c,
        "UPDATE automation_runs SET status = $1, finished_at = $2, run_id = $3 WHERE claim_key = $4 AND status = 'claimed' RETURNING id",
        [status, iso(), runId, key]);
      if (closed.length === 0) throw new LostRace(false); // settled meanwhile: rolls the audit row back
      return true;
    }),

    settleAutomationRun: (key, status, runId, result, extra) => tx(pool, async (c) => {
      const notSettled = { settled: false, disabled: false, automation: undefined };
      // Row locks, run then automation: a second settle of the key waits here and then sees it closed;
      // settles of two keys of one automation read the failure counter one after the other.
      const row = await one<{ status: string }>(c, "SELECT status FROM automation_runs WHERE claim_key = $1 FOR UPDATE", [key]);
      if (row?.status !== "claimed" && row?.status !== "waiting_approval") return notSettled;
      const locked = await one(c, "SELECT * FROM automations WHERE id = $1 FOR UPDATE", [result.automationId]);
      const a = locked && toAutomation(locked);
      // waiting_approval and an uncounted close (interrupted run) record the status, not a result.
      const waiting = status === "waiting_approval" || result.countFailure === false;
      const failures = !a ? 0 : waiting ? a.consecutiveFailures : result.ok ? 0 : a.consecutiveFailures + 1;
      const disable = !!a && a.enabled && result.maxFailures !== null && failures >= result.maxFailures;
      for (const d of extra) await write(c, d, result.at);
      if (a && disable) {
        await write(c, {
          botId: a.botId, runId, actor: "scheduler", initiator: "scheduled", kind: "automation_disabled",
          args: { automationId: a.id, consecutiveFailures: failures }, reason: "too many consecutive failures",
        }, result.at);
      }
      const closed = await q(c,
        "UPDATE automation_runs SET status = $1, finished_at = $2, run_id = $3 WHERE claim_key = $4 AND status IN ('claimed', 'waiting_approval') RETURNING id",
        [status, iso(), runId, key]);
      if (closed.length === 0) throw new LostRace(notSettled); // settled meanwhile: roll the audit rows back
      if (!a) return { settled: true, disabled: false, automation: undefined }; // deleted meanwhile: nothing to count
      if (waiting) await recordStatus(c, a.id, status, result.at);
      else await recordResult(c, a.id, status, result.ok, result.at);
      if (disable) await q(c, "UPDATE automations SET enabled = false WHERE id = $1", [a.id]);
      return { settled: true, disabled: disable, automation: await getAutomation(c, a.id) };
    }),

    receiveEvent: (automationId, runId, at, replay, a) => tx(pool, async (c) => {
      // Busy is read-then-insert, so receives of one automation take turns on an advisory lock.
      await q(c, "SELECT pg_advisory_xact_lock(hashtext('event:' || $1::text))", [automationId]);
      await write(c, a, at);
      // Replay before busy: a repeat of the request that won is a replay, even while its run is in
      // flight. Conditional upsert: only a new or expired key is taken.
      const took = await q(c,
        `INSERT INTO hook_replay (key, expires_at) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET expires_at = excluded.expires_at WHERE hook_replay.expires_at <= $3 RETURNING key`,
        [replay.key, replay.expiresAt, at]);
      if (took.length === 0) throw new LostRace({ replayed: true as const }); // rolls the audit row back
      const busy = await one(c,
        "SELECT 1 FROM automation_runs WHERE automation_id = $1 AND kind = 'event' AND status = 'claimed' LIMIT 1", [automationId]);
      // Busy rolls back the key and the audit row: the sender may retry.
      if (busy) throw new LostRace<{ busy: true } | { replayed: true } | { key: string }>({ busy: true as const });
      const key = eventClaimKey(automationId, runId);
      await insertClaim(c, automationId, key, at, "event");
      return { key };
    }),

    addGrantsAudited: (botId, caps, by, a) => tx(pool, async (c) => {
      await write(c, a);
      await insertGrants(c, botId, caps, by);
    }),

    removeGrantsAudited: (botId, caps, a) => tx(pool, async (c) => {
      await write(c, a);
      await deleteGrants(c, botId, caps);
    }),

    addDenyAudited: (capability, a) => tx(pool, async (c) => {
      await write(c, a);
      await q(c, "INSERT INTO global_policy (capability, kind) VALUES ($1, 'deny') ON CONFLICT DO NOTHING", [capability]);
    }),

    addSecretScopeAudited: (name, scope, a) => tx(pool, async (c) => {
      await write(c, a);
      await q(c, "INSERT INTO secret_scopes (secret_name, scope) VALUES ($1,$2) ON CONFLICT DO NOTHING", [name, scope]);
    }),

    // One DELETE … RETURNING: two callers with the same state get one row and one undefined.
    consumeOAuthState: (state, at) => tx(pool, async (c) => {
      const r = await one<{ server_id: string; code_verifier: string; created_at: number }>(c,
        "DELETE FROM mcp_oauth_pending WHERE state = $1 RETURNING server_id, code_verifier, created_at", [state]);
      if (!r) return undefined; // spent either way: a stale row is deleted too
      return r.created_at > at - OAUTH_STATE_TTL_MS ? { serverId: r.server_id, codeVerifier: r.code_verifier } : undefined;
    }),

    finishOAuthLogin: (serverId, tokens, expiresAt, a) => tx(pool, async (c) => {
      await write(c, a);
      const at = iso();
      const done = await q(c,
        `UPDATE mcp_oauth SET tokens = $1, expires_at = $2, status = 'connected', connected_at = $3, last_error = NULL,
           version = version + 1, updated_at = $3 WHERE server_id = $4 RETURNING server_id`,
        [tokens, expiresAt, at, serverId]);
      if (done.length === 0) throw new Error(`mcp server ${serverId} has no oauth row`); // rolls the audit row back
    }),

    markOAuth: (serverId, status, lastError, a, onlyFrom) => tx(pool, async (c) => {
      await write(c, a);
      // Conditional on the source status; no row means nothing to mark, and the rollback drops the audit row.
      const done = await q(c,
        `UPDATE mcp_oauth SET status = $1, last_error = $2, updated_at = $3
           WHERE server_id = $4 AND ($5::text IS NULL OR status = $5) RETURNING server_id`,
        [status, lastError, iso(), serverId, onlyFrom ?? null]);
      if (done.length === 0) throw new LostRace(false);
      return true;
    }),
  };
}
