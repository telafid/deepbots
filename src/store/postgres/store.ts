import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { SkillConflictError, StoreConflictError, StoreError } from "../errors.ts";
import type { Store } from "../port.ts";
import { BOT_ID, MCP_SERVER_ID, claimKey, type SkillStatus } from "../types.ts";
import { createAtomicOps } from "./atomic.ts";
import {
  appendAudit, deleteGrants, getApproval, getAutomation, getRun, getSkill, insertClaim, insertGrants, json, now,
  recordResult, recordStatus, toApproval, toAudit, toAutomation, toAutoRun, toBot, toOAuth, toRun, toServer, toSkill, toTool,
} from "./rows.ts";
import { one, q, tx } from "./sql.ts";

/** `<tx_id>.<seq>` as its two parts (text, for the `xid8` and `bigint` casts). */
function splitCursor(c: string): [string, string] {
  const m = /^(\d+)\.(\d+)$/.exec(c);
  if (!m) throw new StoreError("cursor do feed inválido");
  return [m[1]!, m[2]!];
}

/** The later of two cursors, in `(tx_id, seq)` order. */
function maxCursor(a: string, b: string): string {
  const [at, as] = splitCursor(a).map(BigInt) as [bigint, bigint];
  const [bt, bs] = splitCursor(b).map(BigInt) as [bigint, bigint];
  return at > bt || (at === bt && as >= bs) ? a : b;
}

/**
 * The Postgres store. Reads and single-statement writes go through the pool; every multi-statement
 * write is one transaction on its own client (`tx`).
 */
export function createPostgresStore(pool: Pool): Store {
  const bots: Store["bots"] = {
    async create(b) {
      const id = b.id ?? randomUUID();
      if (b.id !== undefined && !BOT_ID.test(id)) throw new Error(`invalid bot id: ${JSON.stringify(id)}`);
      const r = await one(pool,
        "INSERT INTO bots (id, name, purpose, system_prompt, model, subagents_json, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *",
        [id, b.name, b.purpose, b.systemPrompt, b.model, JSON.stringify(b.subagents ?? []), now()]);
      return toBot(r!);
    },
    async get(id) {
      const r = await one(pool, "SELECT * FROM bots WHERE id = $1", [id]);
      return r && toBot(r);
    },
    async list() {
      return (await q(pool, "SELECT * FROM bots ORDER BY created_at, id")).map(toBot);
    },
    async setSubagents(id, subagents) {
      await q(pool, "UPDATE bots SET subagents_json = $1 WHERE id = $2", [JSON.stringify(subagents), id]);
    },
    async delete(id) {
      await q(pool, "DELETE FROM bots WHERE id = $1", [id]);
    },
  };

  const grants: Store["grants"] = {
    async list(botId) {
      return (await q(pool, "SELECT capability FROM grants WHERE bot_id = $1 ORDER BY capability", [botId])).map((r) => r.capability);
    },
    add: (botId, caps, by) => tx(pool, (c) => insertGrants(c, botId, caps, by)),
    remove: (botId, caps) => tx(pool, (c) => deleteGrants(c, botId, caps)),
  };

  const globalPolicy: Store["globalPolicy"] = {
    async denies() {
      return (await q(pool, "SELECT capability FROM global_policy ORDER BY capability")).map((r) => r.capability);
    },
    async add(capability) {
      await q(pool, "INSERT INTO global_policy (capability, kind) VALUES ($1, 'deny') ON CONFLICT DO NOTHING", [capability]);
    },
    async remove(capability) {
      await q(pool, "DELETE FROM global_policy WHERE capability = $1", [capability]);
    },
  };

  const secretScopes: Store["secretScopes"] = {
    async add(secretName, scope) {
      await q(pool, "INSERT INTO secret_scopes (secret_name, scope) VALUES ($1,$2) ON CONFLICT DO NOTHING", [secretName, scope]);
    },
    async allowed(secretName, scope) {
      return !!(await one(pool, "SELECT 1 FROM secret_scopes WHERE secret_name = $1 AND scope = $2", [secretName, scope]));
    },
    async names() {
      return (await q(pool, "SELECT DISTINCT secret_name FROM secret_scopes ORDER BY secret_name")).map((r) => r.secret_name);
    },
    async listByPrefix(prefix) {
      const rows = await q(pool,
        "SELECT secret_name, scope FROM secret_scopes WHERE substr(scope, 1, $1) = $2 ORDER BY secret_name, scope", [prefix.length, prefix]);
      return rows.map((r) => ({ name: r.secret_name, scope: r.scope }));
    },
    async listByScope(scope) {
      return (await q(pool, "SELECT secret_name FROM secret_scopes WHERE scope = $1 ORDER BY secret_name", [scope])).map((r) => r.secret_name);
    },
  };

  const audit: Store["audit"] = {
    append: (e) => appendAudit(pool, e),
    async list(filter = {}) {
      const rows = filter.botId
        ? await q(pool, "SELECT * FROM audit WHERE bot_id = $1 ORDER BY seq DESC LIMIT $2", [filter.botId, filter.limit ?? 100])
        : await q(pool, "SELECT * FROM audit ORDER BY seq DESC LIMIT $1", [filter.limit ?? 100]);
      return rows.map(toAudit);
    },
    async runStartArgs(runId) {
      const r = await one(pool, "SELECT args_json FROM audit WHERE run_id = $1 AND kind = 'run_start' ORDER BY seq LIMIT 1", [runId]);
      return r?.args_json == null ? undefined : JSON.parse(r.args_json);
    },
    async runMark() {
      return String((await one<{ n: number }>(pool, "SELECT COALESCE(MAX(seq), 0) AS n FROM audit"))!.n);
    },
    async feed(after, limit) {
      const [txId, seq] = splitCursor(after);
      // One statement: the horizon and the rows come from the same snapshot. Ordered by the
      // qualified columns, never by an alias (see "Resultado do spike").
      const rows = await q(pool,
        `WITH h AS (SELECT pg_snapshot_xmin(pg_current_snapshot()) AS xmin)
         SELECT h.xmin::text AS head_xmin, a.*, a.tx_id::text AS tx_text
           FROM h LEFT JOIN LATERAL (
             SELECT * FROM audit
              WHERE (audit.tx_id, audit.seq) > ($1::xid8, $2::bigint) AND audit.tx_id < h.xmin
              ORDER BY audit.tx_id, audit.seq LIMIT $3
           ) a ON true
          ORDER BY a.tx_id, a.seq`,
        [txId, seq, limit]);
      const entries = rows.filter((r) => r.seq != null).map((r) => ({ cursor: `${r.tx_text}.${r.seq}`, entry: toAudit(r) }));
      // A full page resumes from its last row. Otherwise every row below the horizon was read, so
      // the reader moves up to it (never back).
      const horizon = `${rows[0]!.head_xmin}.0`;
      const last = entries.at(-1)?.cursor ?? after;
      const head = entries.length >= limit ? last : maxCursor(last, horizon);
      return { entries, head };
    },
    async feedHead() {
      const r = await one<{ x: string }>(pool, "SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS x");
      return `${r!.x}.0`;
    },
    async recent(filter = {}) {
      const params: unknown[] = [];
      let where = "";
      if (filter.botId) { params.push(filter.botId); where = `WHERE audit.bot_id = $${params.length}`; }
      params.push(filter.limit ?? 100);
      // The head is the horizon of the same statement: no row written after the list is behind it.
      const rows = await q(pool,
        `WITH h AS (SELECT pg_snapshot_xmin(pg_current_snapshot()) AS xmin)
         SELECT h.xmin::text AS head_xmin, a.*
           FROM h LEFT JOIN LATERAL (
             SELECT * FROM audit ${where} ORDER BY audit.seq DESC LIMIT $${params.length}
           ) a ON true
          ORDER BY a.seq DESC`,
        params);
      return { entries: rows.filter((r) => r.seq != null).map(toAudit), head: `${rows[0]!.head_xmin}.0` };
    },
    async feedLag() {
      // The oldest open transaction that has written (it has an xid) holds the horizon, in any
      // database of the cluster. Without pg_read_all_stats a role sees backend_xid and xact_start
      // only for its own sessions, so a quiet answer would be a guess: report it as unknown.
      const r = await one<{ stats: boolean; ms: number | string | null }>(pool,
        `SELECT pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') AS stats,
                (SELECT COALESCE(floor(extract(epoch FROM now() - min(xact_start)) * 1000), 0)::bigint
                   FROM pg_stat_activity WHERE backend_xid IS NOT NULL AND pid <> pg_backend_pid()) AS ms`);
      if (!r!.stats) return { lagMs: null, reason: "sem pg_read_all_stats" };
      return { lagMs: Math.max(0, Number(r!.ms)) };
    },
    async toolCallsSince(runId, mark) {
      return (await one<{ n: number }>(pool,
        "SELECT COUNT(*)::int AS n FROM audit WHERE run_id = $1 AND kind = 'tool_call' AND seq > $2", [runId, Number(mark)]))!.n;
    },
  };

  const runs: Store["runs"] = {
    async start(r) {
      const row = await one(pool,
        "INSERT INTO runs (id, bot_id, thread_id, initiator, status, started_at) VALUES ($1,$2,$3,$4, 'running', $5) RETURNING *",
        [r.id ?? randomUUID(), r.botId, r.threadId, r.initiator, now()]);
      return toRun(row!);
    },
    get: (id) => getRun(pool, id),
    async setStatus(id, status) {
      await q(pool, "UPDATE runs SET status = $1 WHERE id = $2", [status, id]);
    },
    async finish(id, status, error) {
      await q(pool, "UPDATE runs SET status = $1, finished_at = $2, error = $3 WHERE id = $4", [status, now(), error ?? null, id]);
    },
    async waitingOnThread(threadId) {
      return (await q(pool,
        "SELECT * FROM runs WHERE thread_id = $1 AND status = 'waiting_approval' ORDER BY started_at, created_seq", [threadId])).map(toRun);
    },
    async listByStatus(status) {
      return (await q(pool, "SELECT * FROM runs WHERE status = $1 ORDER BY started_at, created_seq", [status])).map(toRun);
    },
    async list(filter = {}) {
      const limit = filter.limit ?? 50;
      const rows = filter.botId
        ? await q(pool, "SELECT * FROM runs WHERE bot_id = $1 ORDER BY started_at DESC, created_seq DESC LIMIT $2", [filter.botId, limit])
        : await q(pool, "SELECT * FROM runs ORDER BY started_at DESC, created_seq DESC LIMIT $1", [limit]);
      return rows.map(toRun);
    },
    async listByBot(botId, limit = 50) {
      return (await q(pool,
        "SELECT * FROM runs WHERE bot_id = $1 ORDER BY started_at DESC, created_seq DESC LIMIT $2", [botId, limit])).map(toRun);
    },
  };

  const approvals: Store["approvals"] = {
    async create(a) {
      const r = await one(pool,
        "INSERT INTO approvals (id, run_id, bot_id, tool, args_json, status, created_at) VALUES ($1,$2,$3,$4,$5, 'pending', $6) RETURNING *",
        [randomUUID(), a.runId, a.botId, a.tool, json(a.args), now()]);
      return toApproval(r!);
    },
    get: (id) => getApproval(pool, id),
    async decide(id, decision, by) {
      const r = await q(pool,
        "UPDATE approvals SET status = $1, decided_at = $2, decided_by = $3 WHERE id = $4 AND status = 'pending' RETURNING id",
        [decision, now(), by, id]);
      return r.length > 0;
    },
    async hasPending(runId) {
      return !!(await one(pool, "SELECT 1 FROM approvals WHERE run_id = $1 AND status = 'pending' LIMIT 1", [runId]));
    },
    async listPending(botId) {
      const rows = botId
        ? await q(pool, "SELECT * FROM approvals WHERE status = 'pending' AND bot_id = $1 ORDER BY created_at, id", [botId])
        : await q(pool, "SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at, id");
      return rows.map(toApproval);
    },
    async expireOlderThan(ms) {
      // One conditional UPDATE: a row decided meanwhile no longer matches and is left alone.
      const rows = await q(pool,
        `UPDATE approvals SET status = 'expired', decided_at = $1, decided_by = 'system'
          WHERE status = 'pending' AND created_at < $2 RETURNING *`,
        [now(), new Date(Date.now() - ms).toISOString()]);
      return rows.map(toApproval).sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
    },
  };

  const automations: Store["automations"] = {
    async create(a) {
      const r = await one(pool,
        `INSERT INTO automations (id, bot_id, enabled, owner, schedule_json, message, tools_allow_json, session, delivery_json, limits_json, next_run_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
        [randomUUID(), a.botId, a.enabled !== false, a.owner, json(a.schedule), a.message,
          JSON.stringify(a.toolsAllow), a.session, json(a.delivery), json(a.limits), a.nextRunAt ?? null]);
      return toAutomation(r!);
    },
    get: (id) => getAutomation(pool, id),
    async list(botId) {
      const rows = botId
        ? await q(pool, "SELECT * FROM automations WHERE bot_id = $1 ORDER BY id", [botId])
        : await q(pool, "SELECT * FROM automations ORDER BY id");
      return rows.map(toAutomation);
    },
    async listEnabled() {
      return (await q(pool, "SELECT * FROM automations WHERE enabled ORDER BY id")).map(toAutomation);
    },
    async setEnabled(id, enabled) {
      await q(pool, "UPDATE automations SET enabled = $1 WHERE id = $2", [enabled, id]);
    },
    async setNextRun(id, nextRunAt) {
      await q(pool, "UPDATE automations SET next_run_at = $1 WHERE id = $2", [nextRunAt, id]);
    },
    async recordResult(id, status, ok, at = Date.now()) {
      await recordResult(pool, id, status, ok, at);
    },
    async recordStatus(id, status, at = Date.now()) {
      await recordStatus(pool, id, status, at);
    },
    async delete(id) {
      await q(pool, "DELETE FROM automations WHERE id = $1", [id]);
    },
  };

  const automationRuns: Store["automationRuns"] = {
    async claim(automationId, scheduledFor) {
      return insertClaim(pool, automationId, claimKey(automationId, scheduledFor), scheduledFor, "slot");
    },
    async listByStatus(status) {
      return (await q(pool, "SELECT * FROM automation_runs WHERE status = $1 ORDER BY scheduled_for", [status])).map(toAutoRun);
    },
    async byRunId(runId) {
      const r = await one(pool, "SELECT * FROM automation_runs WHERE run_id = $1", [runId]);
      return r && toAutoRun(r);
    },
    async list(automationId, limit = 50) {
      return (await q(pool, "SELECT * FROM automation_runs WHERE automation_id = $1 ORDER BY scheduled_for DESC LIMIT $2",
        [automationId, limit])).map(toAutoRun);
    },
  };

  const mcpServers: Store["mcpServers"] = {
    async create(s) {
      const id = s.id ?? randomUUID();
      if (!MCP_SERVER_ID.test(id)) throw new Error(`invalid mcp server id: ${JSON.stringify(id)}`);
      const auth = s.auth ?? (s.authSecretRef ? "secret" : "none");
      return tx(pool, async (c) => {
        const at = now();
        const r = await one(c,
          "INSERT INTO mcp_servers (id, name, kind, scope, url, auth_secret_ref, auth, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
          [id, s.name, s.kind, s.scope, s.url ?? null, s.authSecretRef ?? null, auth, at]);
        if (auth === "oauth") {
          await q(c, "INSERT INTO mcp_oauth (server_id, status, scopes, updated_at) VALUES ($1, 'login_required', $2, $3)",
            [id, s.oauthScopes ? JSON.stringify(s.oauthScopes) : null, at]);
        }
        return toServer(r!);
      });
    },
    async get(id) {
      const r = await one(pool, "SELECT * FROM mcp_servers WHERE id = $1", [id]);
      return r && toServer(r);
    },
    async list(scope) {
      const rows = scope
        ? await q(pool, "SELECT * FROM mcp_servers WHERE scope = $1 ORDER BY created_at, id", [scope])
        : await q(pool, "SELECT * FROM mcp_servers ORDER BY created_at, id");
      return rows.map(toServer);
    },
    delete: (id) => tx(pool, async (c) => {
      await q(c, "DELETE FROM mcp_tools WHERE server_id = $1", [id]);
      await q(c, "DELETE FROM mcp_oauth_pending WHERE server_id = $1", [id]);
      await q(c, "DELETE FROM mcp_oauth WHERE server_id = $1", [id]);
      await q(c, "DELETE FROM mcp_servers WHERE id = $1", [id]);
    }),
  };

  const mcpOAuth: Store["mcpOAuth"] = {
    async get(serverId) {
      const r = await one(pool, "SELECT * FROM mcp_oauth WHERE server_id = $1", [serverId]);
      return r && toOAuth(r);
    },
    async list() {
      return (await q(pool, "SELECT * FROM mcp_oauth ORDER BY server_id")).map(toOAuth);
    },
    async saveClient(serverId, clientInfo, redirectUri) {
      await q(pool, "UPDATE mcp_oauth SET client_info = $1, redirect_uri = $2, updated_at = $3 WHERE server_id = $4",
        [clientInfo, redirectUri, now(), serverId]);
    },
    async saveDiscovery(serverId, discovery) {
      await q(pool, "UPDATE mcp_oauth SET discovery = $1, updated_at = $2 WHERE server_id = $3", [discovery, now(), serverId]);
    },
    async saveTokens(serverId, tokens, expiresAt, expectedVersion) {
      return (await q(pool,
        "UPDATE mcp_oauth SET tokens = $1, expires_at = $2, version = version + 1, updated_at = $3 WHERE server_id = $4 AND version = $5 RETURNING server_id",
        [tokens, expiresAt, now(), serverId, expectedVersion])).length > 0;
    },
    async putPending(p) {
      // One statement, so one transaction: the older states of this server go with the insert.
      await q(pool,
        `WITH gone AS (DELETE FROM mcp_oauth_pending WHERE server_id = $2)
         INSERT INTO mcp_oauth_pending (state, server_id, code_verifier, created_at) VALUES ($1,$2,$3,$4)`,
        [p.state, p.serverId, p.codeVerifier, p.createdAt]);
    },
  };

  const mcpTools: Store["mcpTools"] = {
    async upsert(t) {
      await q(pool,
        `INSERT INTO mcp_tools (server_id, name, kind, spec_json) VALUES ($1,$2,$3,$4)
         ON CONFLICT (server_id, name) DO UPDATE SET kind = excluded.kind, spec_json = excluded.spec_json`,
        [t.serverId, t.name, t.kind, json(t.spec)]);
    },
    async get(serverId, name) {
      const r = await one(pool, "SELECT * FROM mcp_tools WHERE server_id = $1 AND name = $2", [serverId, name]);
      return r && toTool(r);
    },
    async list(serverId) {
      return (await q(pool, "SELECT * FROM mcp_tools WHERE server_id = $1 ORDER BY name", [serverId])).map(toTool);
    },
    async delete(serverId, name) {
      await q(pool, "DELETE FROM mcp_tools WHERE server_id = $1 AND name = $2", [serverId, name]);
    },
  };

  const mcpTokens: Store["mcpTokens"] = {
    async issue(botId) {
      const token = randomBytes(32).toString("hex");
      await q(pool, "INSERT INTO mcp_tokens (token, bot_id) VALUES ($1,$2)", [token, botId]);
      return token;
    },
    async revoke(token) {
      await q(pool, "DELETE FROM mcp_tokens WHERE token = $1", [token]);
    },
    async botFor(token) {
      return (await one(pool, "SELECT bot_id FROM mcp_tokens WHERE token = $1", [token]))?.bot_id;
    },
  };

  const skills: Store["skills"] = {
    /** Advisory lock per bot: the clash check and the pending count have no row to lock. */
    propose: (s, maxPending) => tx(pool, async (c) => {
      await q(c, "SELECT pg_advisory_xact_lock(hashtext('skills:' || $1::text))", [s.botId]);
      const clash = await one(c, "SELECT status FROM skills WHERE bot_id = $1 AND name = $2 AND status IN ('pending', 'active')",
        [s.botId, s.name]);
      if (clash) throw new SkillConflictError(`a skill named ${s.name} is already ${clash.status}; choose another name`);
      const pending = (await one<{ n: number }>(c,
        "SELECT COUNT(*)::int AS n FROM skills WHERE bot_id = $1 AND status = 'pending'", [s.botId]))!.n;
      if (pending >= maxPending) throw new SkillConflictError(`this bot already has ${pending} pending skills (limit ${maxPending})`);
      const id = randomUUID();
      await appendAudit(c, {
        ts: now(), botId: s.botId, runId: s.runId, actor: "bot", initiator: s.initiator, kind: "skill_proposed", tool: "propose_skill",
        args: { skillId: id, name: s.name, description: s.description, bodyBytes: Buffer.byteLength(s.body, "utf8") },
      });
      const r = await one(c,
        "INSERT INTO skills (id, bot_id, name, description, body, status, proposed_run_id, created_at) VALUES ($1,$2,$3,$4,$5, 'pending', $6, $7) RETURNING *",
        [id, s.botId, s.name, s.description, s.body, s.runId, now()]);
      return toSkill(r!);
    }),
    get: (id) => getSkill(pool, id),
    async list(filter: { status?: SkillStatus; botId?: string } = {}) {
      const where: string[] = [];
      const params: string[] = [];
      if (filter.status) { params.push(filter.status); where.push(`status = $${params.length}`); }
      if (filter.botId) { params.push(filter.botId); where.push(`bot_id = $${params.length}`); }
      const sql = `SELECT * FROM skills${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, id`;
      return (await q(pool, sql, params)).map(toSkill);
    },
    async active(botId, name) {
      const r = await one(pool, "SELECT * FROM skills WHERE bot_id = $1 AND name = $2 AND status = 'active'", [botId, name]);
      return r && toSkill(r);
    },
    /** Row lock on the skill; the active-name unique index decides a clash between two approvals. */
    decide: (id, decision, by) => tx(pool, async (c) => {
      const status: SkillStatus = decision === "approve" ? "active" : "rejected";
      const r = await one(c, "SELECT * FROM skills WHERE id = $1 FOR UPDATE", [id]);
      const s = r && toSkill(r);
      if (!s || s.status !== "pending") throw new SkillConflictError(`a skill está ${s?.status ?? "ausente"}, não pendente`);
      await appendAudit(c, {
        ts: now(), botId: s.botId, runId: null, actor: "operator", initiator: "manual", kind: "skill_decided", tool: "skill",
        args: { skillId: id, name: s.name }, decision: status,
      });
      try {
        const out = await one(c,
          "UPDATE skills SET status = $1, decided_at = $2, decided_by = $3 WHERE id = $4 AND status = 'pending' RETURNING *",
          [status, now(), by, id]);
        return toSkill(out!);
      } catch (err) {
        if (err instanceof StoreConflictError) throw new SkillConflictError(`o bot já tem uma skill ativa chamada ${s.name}`);
        throw err;
      }
    }),
  };

  return {
    kind: "postgres",
    bots, grants, globalPolicy, secretScopes, audit, runs, approvals, automations, automationRuns,
    mcpServers, mcpTools, mcpOAuth, mcpTokens, skills,
    atomic: createAtomicOps(pool),
    close: () => pool.end(),
  };
}
