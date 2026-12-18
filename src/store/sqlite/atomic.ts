import { randomUUID } from "node:crypto";
import { NotPendingError } from "../errors.ts";
import type { AtomicOps, AuditDraft } from "../port.ts";
import { claimKey, eventClaimKey, type Approval, type AuditEntry, type Run } from "../types.ts";
import type { Db } from "./db.ts";
import type { SqliteRepos } from "./store.ts";

/** A login `state` is valid for ten minutes. */
const OAUTH_STATE_TTL_MS = 600_000;

const iso = (at?: number): string => (at === undefined ? new Date() : new Date(at)).toISOString();

/**
 * Thrown inside a transaction when a conditional UPDATE changed no row: another writer got there
 * first. It rolls the transaction (or savepoint) back, and the op resolves with `outcome`.
 */
class LostRace<T> extends Error {
  constructor(readonly outcome: T) {
    super("lost race");
  }
}

/**
 * The SQLite atomic operations. Each one is a single synchronous IMMEDIATE transaction (the write
 * lock is held from the first read), with no `await` inside. Audit rows are written first: if an
 * audit insert throws, the transaction rolls back and nothing of the operation is written.
 */
export function createAtomicOps(db: Db, repos: SqliteRepos): AtomicOps {
  const { approvals, audit, automationRuns, automations, globalPolicy, grants, runs, secretScopes } = repos;
  /** Runs `fn` in one IMMEDIATE transaction; a throw becomes a rejection, never a sync throw. */
  const tx = <T>(fn: () => T): Promise<T> => {
    try {
      return Promise.resolve(db.transaction(fn).immediate());
    } catch (e) {
      if (e instanceof LostRace) return Promise.resolve(e.outcome as T);
      return Promise.reject(e);
    }
  };
  /** Conditional end of a run: only from `running` or `waiting_approval`. Returns whether it changed. */
  const finishOpenRun = (runId: string, status: string, error: string | null): boolean =>
    db.prepare(
      "UPDATE runs SET status = ?, finished_at = ?, error = ? WHERE id = ? AND status IN ('running', 'waiting_approval')",
    ).run(status, iso(), error, runId).changes > 0;
  /** Conditional status change of a run. Returns whether it changed. */
  const setRunStatusFrom = (runId: string, from: string, to: string): boolean =>
    db.prepare("UPDATE runs SET status = ? WHERE id = ? AND status = ?").run(to, runId, from).changes > 0;
  const write = (d: AuditDraft, at?: number): number => audit.append(db, { ...d, ts: iso(at) });
  const runIsOpen = (r: Run | undefined): r is Run => r?.status === "running" || r?.status === "waiting_approval";
  const notPending = (id: string) => new NotPendingError(`approval ${id} is not pending`);
  /** Compare-and-set of next_run_at. Returns whether it moved. */
  const moveNextRun = (id: string, expected: number | null, next: number | null): boolean =>
    db.prepare("UPDATE automations SET next_run_at = ? WHERE id = ? AND next_run_at IS ?").run(next, id, expected).changes > 0;

  return {
    startRun: (r, a) => tx(() => {
      write(a);
      return runs.start(db, r);
    }),

    finishRun: (runId, status, error, a) => tx(() => {
      if (!runIsOpen(runs.get(db, runId))) return false;
      write(a);
      if (!finishOpenRun(runId, status, error)) throw new LostRace(false); // rolls the audit row back
      return true;
    }),

    pauseForApproval: (runId, a, au) => tx((): Approval | undefined => {
      if (runs.get(db, runId)?.status !== "running") return undefined; // closed meanwhile (swept): no approval
      // Both rows carry the approval id, which only exists here.
      const id = randomUUID();
      write({ ...au.requested, reason: id });
      write({ ...au.runEnd, reason: id });
      // Conditional: only a running run waits. A lost race rolls the audit rows back.
      if (!setRunStatusFrom(runId, "running", "waiting_approval")) throw new LostRace(undefined);
      db.prepare(
        "INSERT INTO approvals (id, run_id, bot_id, tool, args_json, status, created_at) VALUES (?,?,?,?,?, 'pending', ?)",
      ).run(id, runId, a.botId, a.tool, JSON.stringify(a.args ?? null), iso());
      return approvals.get(db, id)!;
    }),

    decideAndResume: (approvalId, decision, by, au) => tx(() => {
      const a = approvals.get(db, approvalId);
      if (a?.status !== "pending") throw notPending(approvalId);
      write(au.decision);
      write(au.runStart);
      // Conditional UPDATE: a lost race throws, and the rollback drops the rows above.
      if (!approvals.decide(db, approvalId, decision, by)) throw notPending(approvalId);
      // Only a waiting run resumes; one closed meanwhile loses like a decided approval.
      if (!setRunStatusFrom(a.runId, "waiting_approval", "running")) throw notPending(approvalId);
    }),

    expireAndFinishRuns: (cutoffIso, auditFor) => tx(() => {
      const ids = (db.prepare("SELECT id FROM approvals WHERE status = 'pending' AND created_at < ? ORDER BY created_at, id")
        .all(cutoffIso) as { id: string }[]).map((r) => r.id);
      const decidedAt = iso();
      // One savepoint per approval: one decided meanwhile is skipped (no audit row), the rest expire.
      const expireOne = db.transaction((id: string): Approval => {
        const pending = approvals.get(db, id);
        if (pending?.status !== "pending") throw new LostRace(undefined);
        const expired: Approval = { ...pending, status: "expired", decidedAt, decidedBy: "system" };
        for (const d of auditFor(expired, runs.get(db, pending.runId))) write(d);
        const info = db.prepare(
          "UPDATE approvals SET status = 'expired', decided_at = ?, decided_by = 'system' WHERE id = ? AND status = 'pending'",
        ).run(decidedAt, id);
        if (info.changes === 0) throw new LostRace(undefined);
        runs.finish(db, pending.runId, "expired");
        return approvals.get(db, id)!;
      });
      const out: Approval[] = [];
      for (const id of ids) {
        try {
          out.push(expireOne(id));
        } catch (e) {
          if (!(e instanceof LostRace)) throw e;
        }
      }
      return out;
    }),

    sweepInterrupted: (reason) => {
      // Mirrors recovery.ts: running runs, and waiting runs with no pending approval. One run per transaction.
      const isStale = (r: Run | undefined): r is Run =>
        r?.status === "running" || (r?.status === "waiting_approval" && !approvals.hasPending(db, r.id));
      const sweep = db.transaction((id: string): Run | undefined => {
        const r = runs.get(db, id);
        if (!isStale(r)) return undefined;
        write({
          botId: r.botId, runId: r.id, actor: "operator", initiator: r.initiator as AuditEntry["initiator"],
          kind: "run_end", decision: "error", reason,
        });
        if (!finishOpenRun(r.id, "error", reason)) throw new LostRace(undefined);
        return runs.get(db, r.id);
      });
      try {
        const stale = [...runs.listByStatus(db, "running"), ...runs.listByStatus(db, "waiting_approval")].filter(isStale);
        const swept: Run[] = [];
        for (const r of stale) {
          try {
            const done = sweep.immediate(r.id);
            if (done) swept.push(done);
          } catch (e) {
            if (!(e instanceof LostRace)) throw e; // closed meanwhile: not ours to sweep
          }
        }
        return Promise.resolve(swept);
      } catch (e) {
        return Promise.reject(e);
      }
    },

    claimSlot: (automationId, scheduledFor, expectedNextRunAt, nextRunAt, au) => tx(() => {
      for (const d of au?.rows ?? []) write(d, au!.at);
      // Compare-and-set; like the inline code, next_run_at moves even when the minute is already held.
      if (!moveNextRun(automationId, expectedNextRunAt, nextRunAt)) throw new LostRace(null); // rolls the audit rows back
      return automationRuns.claim(db, automationId, scheduledFor) ? claimKey(automationId, scheduledFor) : null;
    }),

    advanceSlot: (automationId, expectedNextRunAt, nextRunAt, au, at, opts = {}) => tx(() => {
      for (const d of au) write(d, at);
      if (!moveNextRun(automationId, expectedNextRunAt, nextRunAt)) throw new LostRace(false); // rolls the audit rows back
      if (opts.skipped) automations.recordStatus(db, automationId, "skipped", at);
      if (opts.disable) automations.setEnabled(db, automationId, false);
      return true;
    }),

    skipSlots: (_automationId, a, at, key) => tx(() => {
      if (key !== undefined) {
        const row = db.prepare("SELECT status FROM automation_runs WHERE claim_key = ?").get(key) as { status: string } | undefined;
        if (row?.status !== "claimed") return;
      }
      write(a, at);
      if (key !== undefined) {
        const info = db.prepare("UPDATE automation_runs SET status = 'skipped', finished_at = ? WHERE claim_key = ? AND status = 'claimed'")
          .run(iso(), key);
        if (info.changes === 0) throw new LostRace(undefined); // no skip, so no audit row
      }
    }),

    finishAutomationRun: (key, status, runId, a, at) => tx(() => {
      const row = db.prepare("SELECT status FROM automation_runs WHERE claim_key = ?").get(key) as { status: string } | undefined;
      if (row?.status !== "claimed") return false;
      write(a, at);
      const closed = db.prepare(
        "UPDATE automation_runs SET status = ?, finished_at = ?, run_id = ? WHERE claim_key = ? AND status = 'claimed'",
      ).run(status, iso(), runId, key);
      if (closed.changes === 0) throw new LostRace(false); // settled meanwhile: rolls the audit row back
      return true;
    }),

    settleAutomationRun: (key, status, runId, result, extra) => tx(() => {
      const notSettled = { settled: false, disabled: false, automation: undefined };
      const row = db.prepare("SELECT status FROM automation_runs WHERE claim_key = ?").get(key) as { status: string } | undefined;
      if (row?.status !== "claimed" && row?.status !== "waiting_approval") return notSettled;
      const a = automations.get(db, result.automationId);
      // waiting_approval and an uncounted close (interrupted run) record the status, not a result.
      const waiting = status === "waiting_approval" || result.countFailure === false;
      const failures = !a ? 0 : waiting ? a.consecutiveFailures : result.ok ? 0 : a.consecutiveFailures + 1;
      const disable = !!a && a.enabled && result.maxFailures !== null && failures >= result.maxFailures;
      for (const d of extra) write(d, result.at);
      if (a && disable) {
        write({
          botId: a.botId, runId, actor: "scheduler", initiator: "scheduled", kind: "automation_disabled",
          args: { automationId: a.id, consecutiveFailures: failures }, reason: "too many consecutive failures",
        }, result.at);
      }
      const closed = db.prepare(
        "UPDATE automation_runs SET status = ?, finished_at = ?, run_id = ? WHERE claim_key = ? AND status IN ('claimed', 'waiting_approval')",
      ).run(status, iso(), runId, key);
      if (closed.changes === 0) throw new LostRace(notSettled); // settled meanwhile: roll the audit rows back
      if (!a) return { settled: true, disabled: false, automation: undefined }; // deleted meanwhile: nothing to count
      if (waiting) automations.recordStatus(db, a.id, status, result.at);
      else automations.recordResult(db, a.id, status, result.ok, result.at);
      if (disable) automations.setEnabled(db, a.id, false);
      return { settled: true, disabled: disable, automation: automations.get(db, a.id) };
    }),

    receiveEvent: (automationId, runId, at, replay, a) => tx(() => {
      // Replay before busy: a repeat of the request that won is a replay, even while its run is in flight.
      const seen = db.prepare("SELECT expires_at FROM hook_replay WHERE key = ?").get(replay.key) as { expires_at: number } | undefined;
      if (seen && seen.expires_at > at) return { replayed: true as const };
      const busy = db.prepare(
        "SELECT 1 FROM automation_runs WHERE automation_id = ? AND kind = 'event' AND status = 'claimed' LIMIT 1",
      ).get(automationId);
      if (busy) return { busy: true as const }; // the key is not written: the sender may retry
      write(a, at);
      // Conditional upsert: only a new or expired key is taken. Losing it means another request won.
      const took = db.prepare(
        `INSERT INTO hook_replay (key, expires_at) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET expires_at = excluded.expires_at WHERE hook_replay.expires_at <= ?`,
      ).run(replay.key, replay.expiresAt, at);
      if (took.changes === 0) throw new LostRace({ replayed: true as const }); // rolls the audit row back
      const key = eventClaimKey(automationId, runId);
      db.prepare(
        "INSERT INTO automation_runs (id, automation_id, claim_key, scheduled_for, status, started_at, kind) VALUES (?,?,?,?, 'claimed', ?, 'event')",
      ).run(randomUUID(), automationId, key, at, iso());
      return { key };
    }),

    addGrantsAudited: (botId, caps, by, a) => tx(() => {
      write(a);
      grants.add(db, botId, caps, by);
    }),

    removeGrantsAudited: (botId, caps, a) => tx(() => {
      write(a);
      grants.remove(db, botId, caps);
    }),

    addDenyAudited: (capability, a) => tx(() => {
      write(a);
      globalPolicy.add(db, capability);
    }),

    addSecretScopeAudited: (name, scope, a) => tx(() => {
      write(a);
      secretScopes.add(db, name, scope);
    }),

    consumeOAuthState: (state, at) => tx(() => {
      const r = db.prepare("SELECT server_id, code_verifier, created_at FROM mcp_oauth_pending WHERE state = ?")
        .get(state) as { server_id: string; code_verifier: string; created_at: number } | undefined;
      if (!r) return undefined;
      db.prepare("DELETE FROM mcp_oauth_pending WHERE state = ?").run(state); // spent either way
      return r.created_at > at - OAUTH_STATE_TTL_MS ? { serverId: r.server_id, codeVerifier: r.code_verifier } : undefined;
    }),

    finishOAuthLogin: (serverId, tokens, expiresAt, a) => tx(() => {
      write(a);
      const at = iso();
      const info = db.prepare(
        `UPDATE mcp_oauth SET tokens = ?, expires_at = ?, status = 'connected', connected_at = ?, last_error = NULL,
           version = version + 1, updated_at = ? WHERE server_id = ?`,
      ).run(tokens, expiresAt, at, at, serverId);
      if (info.changes === 0) throw new Error(`mcp server ${serverId} has no oauth row`); // rolls the audit row back
    }),

    markOAuth: (serverId, status, lastError, a, onlyFrom) => tx(() => {
      const cur = db.prepare("SELECT status FROM mcp_oauth WHERE server_id = ?").get(serverId) as { status: string } | undefined;
      if (!cur || (onlyFrom !== undefined && cur.status !== onlyFrom)) return false;
      write(a);
      const info = db.prepare(
        "UPDATE mcp_oauth SET status = ?, last_error = ?, updated_at = ? WHERE server_id = ? AND status = ?",
      ).run(status, lastError, iso(), serverId, cur.status);
      if (info.changes === 0) throw new LostRace(false); // rolls the audit row back
      return true;
    }),
  };
}
