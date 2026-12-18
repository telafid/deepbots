import { randomBytes, randomUUID } from "node:crypto";
import { SkillConflictError } from "../errors.ts";
import type { FeedLag, Store } from "../port.ts";
import {
  BOT_ID, MCP_SERVER_ID, claimKey,
  type Approval, type AuditEntry, type Automation, type AutomationRun, type Bot,
  type McpOAuth, type McpServer, type McpTool, type NewAutomation, type NewBot, type NewMcpServer, type Run,
  type RunStatus, type Skill, type SkillStatus,
} from "../types.ts";
import { createAtomicOps } from "./atomic.ts";
import type { Db } from "./db.ts";

// The SQLite adapter. Each repo is synchronous SQL over `db` (first argument); `createSqliteStore`
// wraps them into the async port. The atomic operations reuse the same sync repos inside one
// transaction, so `createAtomicOps` receives them.

const now = () => new Date().toISOString();
const json = (v: unknown) => JSON.stringify(v ?? null);
const parse = <T>(s: string | null | undefined, fallback: T): T =>
  s == null ? fallback : (JSON.parse(s) as T);

type Row = Record<string, any>;

// ---- bots ----
const toBot = (r: Row): Bot => ({
  id: r.id, name: r.name, purpose: r.purpose, systemPrompt: r.system_prompt,
  model: r.model, subagents: parse(r.subagents_json, []), createdAt: r.created_at,
});
const bots = {
  create(db: Db, b: NewBot): Bot {
    const id = b.id ?? randomUUID();
    if (b.id !== undefined && !BOT_ID.test(id)) throw new Error(`invalid bot id: ${JSON.stringify(id)}`);
    db.prepare(
      "INSERT INTO bots (id, name, purpose, system_prompt, model, subagents_json, created_at) VALUES (?,?,?,?,?,?,?)",
    ).run(id, b.name, b.purpose, b.systemPrompt, b.model, JSON.stringify(b.subagents ?? []), now());
    return bots.get(db, id)!;
  },
  get(db: Db, id: string): Bot | undefined {
    const r = db.prepare("SELECT * FROM bots WHERE id = ?").get(id) as Row | undefined;
    return r && toBot(r);
  },
  list(db: Db): Bot[] {
    return (db.prepare("SELECT * FROM bots ORDER BY created_at, id").all() as Row[]).map(toBot);
  },
  setSubagents(db: Db, id: string, subagents: unknown[]): void {
    db.prepare("UPDATE bots SET subagents_json = ? WHERE id = ?").run(JSON.stringify(subagents), id);
  },
  delete(db: Db, id: string): void {
    db.prepare("DELETE FROM bots WHERE id = ?").run(id);
  },
};

// ---- grants ----
const grants = {
  list(db: Db, botId: string): string[] {
    return (db.prepare("SELECT capability FROM grants WHERE bot_id = ? ORDER BY capability").all(botId) as Row[])
      .map((r) => r.capability);
  },
  add(db: Db, botId: string, caps: string[], by: string): void {
    const st = db.prepare(
      "INSERT OR IGNORE INTO grants (bot_id, capability, granted_at, granted_by) VALUES (?,?,?,?)",
    );
    db.transaction(() => caps.forEach((c) => st.run(botId, c, now(), by)))();
  },
  remove(db: Db, botId: string, caps: string[]): void {
    const st = db.prepare("DELETE FROM grants WHERE bot_id = ? AND capability = ?");
    db.transaction(() => caps.forEach((c) => st.run(botId, c)))();
  },
};

// ---- global policy / secret scopes ----
const globalPolicy = {
  denies(db: Db): string[] {
    return (db.prepare("SELECT capability FROM global_policy ORDER BY capability").all() as Row[])
      .map((r) => r.capability);
  },
  add(db: Db, capability: string): void {
    db.prepare("INSERT OR IGNORE INTO global_policy (capability, kind) VALUES (?, 'deny')").run(capability);
  },
  remove(db: Db, capability: string): void {
    db.prepare("DELETE FROM global_policy WHERE capability = ?").run(capability);
  },
};
const secretScopes = {
  add(db: Db, secretName: string, scope: string): void {
    db.prepare("INSERT OR IGNORE INTO secret_scopes (secret_name, scope) VALUES (?,?)").run(secretName, scope);
  },
  allowed(db: Db, secretName: string, scope: string): boolean {
    return !!db.prepare("SELECT 1 FROM secret_scopes WHERE secret_name = ? AND scope = ?").get(secretName, scope);
  },
  /** Every secret name that has at least one scope. */
  names(db: Db): string[] {
    return (db.prepare("SELECT DISTINCT secret_name FROM secret_scopes ORDER BY secret_name").all() as Row[]).map((r) => r.secret_name);
  },
  /** Every `(secret, scope)` pair whose scope starts with `prefix`, ordered by secret name then scope. */
  listByPrefix(db: Db, prefix: string): { name: string; scope: string }[] {
    const rows = db.prepare("SELECT secret_name, scope FROM secret_scopes WHERE substr(scope, 1, ?) = ? ORDER BY secret_name, scope")
      .all(prefix.length, prefix) as { secret_name: string; scope: string }[];
    return rows.map((r) => ({ name: r.secret_name, scope: r.scope }));
  },
  /** Names of the secrets allowed for `scope`, in a stable (alphabetical) order. */
  listByScope(db: Db, scope: string): string[] {
    const rows = db.prepare("SELECT secret_name FROM secret_scopes WHERE scope = ? ORDER BY secret_name").all(scope) as { secret_name: string }[];
    return rows.map((r) => r.secret_name);
  },
};

// ---- audit ----
const toAudit = (r: Row): AuditEntry => {
  const e: AuditEntry = {
    seq: r.seq, ts: r.ts, botId: r.bot_id, runId: r.run_id, actor: r.actor, initiator: r.initiator, kind: r.kind,
  };
  if (r.tool != null) e.tool = r.tool;
  if (r.args_json != null) e.args = JSON.parse(r.args_json);
  if (r.decision != null) e.decision = r.decision;
  if (r.reason != null) e.reason = r.reason;
  return e;
};
const audit = {
  append(db: Db, e: AuditEntry): number {
    const info = db.prepare(
      "INSERT INTO audit (ts, bot_id, run_id, actor, initiator, kind, tool, args_json, decision, reason) VALUES (?,?,?,?,?,?,?,?,?,?)",
    ).run(
      e.ts, e.botId, e.runId, e.actor, e.initiator, e.kind, e.tool ?? null,
      e.args === undefined ? null : JSON.stringify(e.args), e.decision ?? null, e.reason ?? null,
    );
    return Number(info.lastInsertRowid);
  },
  /** Newest first. */
  list(db: Db, filter: { botId?: string; limit?: number } = {}): AuditEntry[] {
    const rows = filter.botId
      ? db.prepare("SELECT * FROM audit WHERE bot_id = ? ORDER BY seq DESC LIMIT ?").all(filter.botId, filter.limit ?? 100)
      : db.prepare("SELECT * FROM audit ORDER BY seq DESC LIMIT ?").all(filter.limit ?? 100);
    return (rows as Row[]).map(toAudit);
  },
  /**
   * Rows with `seq > after`, ascending. Writes are serial, so the seq order is the commit order and
   * the seq is the cursor. `head` is the last row of the page, or `after` when it is empty.
   */
  feed(db: Db, after: string, limit: number): { entries: { cursor: string; entry: AuditEntry }[]; head: string } {
    const rows = (db.prepare("SELECT * FROM audit WHERE seq > ? ORDER BY seq LIMIT ?").all(Number(after), limit) as Row[]).map(toAudit);
    const entries = rows.map((entry) => ({ cursor: String(entry.seq), entry }));
    return { entries, head: entries.at(-1)?.cursor ?? after };
  },
  /** The highest `seq` (0 when empty): rows written later have a higher one. */
  feedHead(db: Db): string {
    return String((db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM audit").get() as Row).m);
  },
  /** `list` plus the feed head, read in one transaction so no row falls between them. */
  recent(db: Db, filter: { botId?: string; limit?: number } = {}): { entries: AuditEntry[]; head: string } {
    return db.transaction(() => ({ entries: audit.list(db, filter), head: audit.feedHead(db) }))();
  },
  /** Writes are serial: nothing holds the feed back. */
  feedLag(_db: Db): FeedLag {
    return { lagMs: 0 };
  },
  /** Args of the first `run_start` row of a run (the runner stores the run's inputs there). */
  runStartArgs(db: Db, runId: string): unknown {
    const r = db.prepare("SELECT args_json FROM audit WHERE run_id = ? AND kind = 'run_start' ORDER BY seq LIMIT 1").get(runId) as Row | undefined;
    return r?.args_json == null ? undefined : JSON.parse(r.args_json);
  },
};

// ---- runs ----
const toRun = (r: Row): Run => ({
  id: r.id, botId: r.bot_id, threadId: r.thread_id, initiator: r.initiator, status: r.status,
  startedAt: r.started_at, finishedAt: r.finished_at, error: r.error,
});
const runs = {
  start(db: Db, r: { botId: string; threadId: string; initiator: string; id?: string }): Run {
    const id = r.id ?? randomUUID();
    db.prepare(
      "INSERT INTO runs (id, bot_id, thread_id, initiator, status, started_at) VALUES (?,?,?,?, 'running', ?)",
    ).run(id, r.botId, r.threadId, r.initiator, now());
    return runs.get(db, id)!;
  },
  get(db: Db, id: string): Run | undefined {
    const r = db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as Row | undefined;
    return r && toRun(r);
  },
  setStatus(db: Db, id: string, status: RunStatus): void {
    db.prepare("UPDATE runs SET status = ? WHERE id = ?").run(status, id);
  },
  finish(db: Db, id: string, status: RunStatus, error?: string): void {
    db.prepare("UPDATE runs SET status = ?, finished_at = ?, error = ? WHERE id = ?")
      .run(status, now(), error ?? null, id);
  },
  /** Runs on `threadId` that wait for a human decision. */
  waitingOnThread(db: Db, threadId: string): Run[] {
    return (db.prepare("SELECT * FROM runs WHERE thread_id = ? AND status = 'waiting_approval' ORDER BY started_at, rowid")
      .all(threadId) as Row[]).map(toRun);
  },
  listByStatus(db: Db, status: RunStatus): Run[] {
    return (db.prepare("SELECT * FROM runs WHERE status = ? ORDER BY started_at, rowid").all(status) as Row[]).map(toRun);
  },
  /** Newest first, optionally for one bot. */
  list(db: Db, filter: { botId?: string; limit?: number } = {}): Run[] {
    const limit = filter.limit ?? 50;
    const rows = filter.botId
      ? db.prepare("SELECT * FROM runs WHERE bot_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?").all(filter.botId, limit)
      : db.prepare("SELECT * FROM runs ORDER BY started_at DESC, rowid DESC LIMIT ?").all(limit);
    return (rows as Row[]).map(toRun);
  },
  listByBot(db: Db, botId: string, limit = 50): Run[] {
    return (db.prepare("SELECT * FROM runs WHERE bot_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?")
      .all(botId, limit) as Row[]).map(toRun);
  },
};

// ---- approvals ----
const toApproval = (r: Row): Approval => ({
  id: r.id, runId: r.run_id, botId: r.bot_id, tool: r.tool, args: parse(r.args_json, null),
  status: r.status, createdAt: r.created_at, decidedAt: r.decided_at, decidedBy: r.decided_by,
});
const approvals = {
  create(db: Db, a: { runId: string; botId: string; tool: string; args: unknown }): Approval {
    const id = randomUUID();
    db.prepare(
      "INSERT INTO approvals (id, run_id, bot_id, tool, args_json, status, created_at) VALUES (?,?,?,?,?, 'pending', ?)",
    ).run(id, a.runId, a.botId, a.tool, json(a.args), now());
    return approvals.get(db, id)!;
  },
  get(db: Db, id: string): Approval | undefined {
    const r = db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Row | undefined;
    return r && toApproval(r);
  },
  /** Only a pending approval can be decided; returns false otherwise. */
  decide(db: Db, id: string, decision: "approved" | "rejected", by: string): boolean {
    const info = db.prepare(
      "UPDATE approvals SET status = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'",
    ).run(decision, now(), by, id);
    return info.changes > 0;
  },
  /** True when `runId` has at least one approval still pending. */
  hasPending(db: Db, runId: string): boolean {
    return !!db.prepare("SELECT 1 FROM approvals WHERE run_id = ? AND status = 'pending' LIMIT 1").get(runId);
  },
  listPending(db: Db, botId?: string): Approval[] {
    const rows = botId
      ? db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND bot_id = ? ORDER BY created_at, id").all(botId)
      : db.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at, id").all();
    return (rows as Row[]).map(toApproval);
  },
  /** Expire pending approvals older than `ms`; returns the expired rows. */
  expireOlderThan(db: Db, ms: number): Approval[] {
    const cutoff = new Date(Date.now() - ms).toISOString();
    return db.transaction(() => {
      const rows = db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND created_at < ?").all(cutoff) as Row[];
      const st = db.prepare("UPDATE approvals SET status = 'expired', decided_at = ?, decided_by = 'system' WHERE id = ?");
      const decidedAt = now();
      rows.forEach((r) => st.run(decidedAt, r.id));
      return rows.map((r) => toApproval({ ...r, status: "expired", decided_at: decidedAt, decided_by: "system" }));
    })();
  },
};

// ---- automations ----
const toAutomation = (r: Row): Automation => ({
  id: r.id, botId: r.bot_id, enabled: !!r.enabled, owner: r.owner,
  schedule: parse(r.schedule_json, null), message: r.message,
  toolsAllow: parse(r.tools_allow_json, []), session: r.session,
  delivery: parse(r.delivery_json, {}), limits: parse(r.limits_json, {}),
  nextRunAt: r.next_run_at, lastRunAt: r.last_run_at,
  consecutiveFailures: r.consecutive_failures, lastStatus: r.last_status,
});
const automations = {
  create(db: Db, a: NewAutomation): Automation {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO automations (id, bot_id, enabled, owner, schedule_json, message, tools_allow_json, session, delivery_json, limits_json, next_run_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id, a.botId, a.enabled === false ? 0 : 1, a.owner, json(a.schedule), a.message,
      JSON.stringify(a.toolsAllow), a.session, json(a.delivery), json(a.limits), a.nextRunAt ?? null,
    );
    return automations.get(db, id)!;
  },
  get(db: Db, id: string): Automation | undefined {
    const r = db.prepare("SELECT * FROM automations WHERE id = ?").get(id) as Row | undefined;
    return r && toAutomation(r);
  },
  list(db: Db, botId?: string): Automation[] {
    const rows = botId
      ? db.prepare("SELECT * FROM automations WHERE bot_id = ? ORDER BY id").all(botId)
      : db.prepare("SELECT * FROM automations ORDER BY id").all();
    return (rows as Row[]).map(toAutomation);
  },
  listEnabled(db: Db): Automation[] {
    return (db.prepare("SELECT * FROM automations WHERE enabled = 1 ORDER BY id").all() as Row[]).map(toAutomation);
  },
  setEnabled(db: Db, id: string, enabled: boolean): void {
    db.prepare("UPDATE automations SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
  },
  setNextRun(db: Db, id: string, nextRunAt: number | null): void {
    db.prepare("UPDATE automations SET next_run_at = ? WHERE id = ?").run(nextRunAt, id);
  },
  /** Record an outcome; failures accumulate, success resets the counter. */
  recordResult(db: Db, id: string, status: string, ok: boolean, at: number = Date.now()): void {
    db.prepare(
      `UPDATE automations SET last_run_at = ?, last_status = ?,
         consecutive_failures = CASE WHEN ? THEN 0 ELSE consecutive_failures + 1 END WHERE id = ?`,
    ).run(at, status, ok ? 1 : 0, id);
  },
  /** Record a status without touching the failure counter (skipped slots, runs waiting for approval). */
  recordStatus(db: Db, id: string, status: string, at: number = Date.now()): void {
    db.prepare("UPDATE automations SET last_run_at = ?, last_status = ? WHERE id = ?").run(at, status, id);
  },
  delete(db: Db, id: string): void {
    db.prepare("DELETE FROM automations WHERE id = ?").run(id);
  },
};

const toAutoRun = (r: Row): AutomationRun => ({
  id: r.id, automationId: r.automation_id, claimKey: r.claim_key, scheduledFor: r.scheduled_for,
  status: r.status, startedAt: r.started_at, finishedAt: r.finished_at, runId: r.run_id,
});
const automationRuns = {
  /** Claim the minute slot; false when another claimant already holds it. */
  claim(db: Db, automationId: string, scheduledFor: number): boolean {
    const key = claimKey(automationId, scheduledFor);
    const info = db.prepare(
      "INSERT OR IGNORE INTO automation_runs (id, automation_id, claim_key, scheduled_for, status, started_at) VALUES (?,?,?,?, 'claimed', ?)",
    ).run(randomUUID(), automationId, key, scheduledFor, now());
    return info.changes > 0;
  },
  /** Automation runs in `status`, oldest slot first. */
  listByStatus(db: Db, status: string): AutomationRun[] {
    return (db.prepare("SELECT * FROM automation_runs WHERE status = ? ORDER BY scheduled_for").all(status) as Row[]).map(toAutoRun);
  },
  /** The automation run that started bot run `runId`, if any. */
  byRunId(db: Db, runId: string): AutomationRun | undefined {
    const r = db.prepare("SELECT * FROM automation_runs WHERE run_id = ?").get(runId) as Row | undefined;
    return r && toAutoRun(r);
  },
  list(db: Db, automationId: string, limit = 50): AutomationRun[] {
    return (db.prepare("SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY scheduled_for DESC LIMIT ?")
      .all(automationId, limit) as Row[]).map(toAutoRun);
  },
};

// ---- MCP ----
const toServer = (r: Row): McpServer => ({
  id: r.id, name: r.name, kind: r.kind, scope: r.scope, url: r.url,
  authSecretRef: r.auth_secret_ref, auth: r.auth, createdAt: r.created_at,
});
const mcpServers = {
  create(db: Db, s: NewMcpServer): McpServer {
    const id = s.id ?? randomUUID();
    if (!MCP_SERVER_ID.test(id)) throw new Error(`invalid mcp server id: ${JSON.stringify(id)}`);
    const auth = s.auth ?? (s.authSecretRef ? "secret" : "none");
    db.transaction(() => {
      const at = now();
      db.prepare(
        "INSERT INTO mcp_servers (id, name, kind, scope, url, auth_secret_ref, auth, created_at) VALUES (?,?,?,?,?,?,?,?)",
      ).run(id, s.name, s.kind, s.scope, s.url ?? null, s.authSecretRef ?? null, auth, at);
      if (auth === "oauth") {
        db.prepare("INSERT INTO mcp_oauth (server_id, status, scopes, updated_at) VALUES (?, 'login_required', ?, ?)")
          .run(id, s.oauthScopes ? JSON.stringify(s.oauthScopes) : null, at);
      }
    })();
    return mcpServers.get(db, id)!;
  },
  get(db: Db, id: string): McpServer | undefined {
    const r = db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(id) as Row | undefined;
    return r && toServer(r);
  },
  list(db: Db, scope?: string): McpServer[] {
    const rows = scope
      ? db.prepare("SELECT * FROM mcp_servers WHERE scope = ? ORDER BY created_at, id").all(scope)
      : db.prepare("SELECT * FROM mcp_servers ORDER BY created_at, id").all();
    return (rows as Row[]).map(toServer);
  },
  delete(db: Db, id: string): void {
    db.transaction(() => {
      db.prepare("DELETE FROM mcp_tools WHERE server_id = ?").run(id);
      // Explicit, so it holds with or without foreign key enforcement.
      db.prepare("DELETE FROM mcp_oauth_pending WHERE server_id = ?").run(id);
      db.prepare("DELETE FROM mcp_oauth WHERE server_id = ?").run(id);
      db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(id);
    })();
  },
};
const toOAuth = (r: Row): McpOAuth => ({
  serverId: r.server_id, status: r.status, scopes: parse(r.scopes, null), clientInfo: r.client_info,
  redirectUri: r.redirect_uri, discovery: r.discovery, tokens: r.tokens, version: r.version,
  expiresAt: r.expires_at, connectedAt: r.connected_at, updatedAt: r.updated_at, lastError: r.last_error,
});
const mcpOAuth = {
  get(db: Db, serverId: string): McpOAuth | undefined {
    const r = db.prepare("SELECT * FROM mcp_oauth WHERE server_id = ?").get(serverId) as Row | undefined;
    return r && toOAuth(r);
  },
  list(db: Db): McpOAuth[] {
    return (db.prepare("SELECT * FROM mcp_oauth ORDER BY server_id").all() as Row[]).map(toOAuth);
  },
  saveClient(db: Db, serverId: string, clientInfo: string, redirectUri: string): void {
    db.prepare("UPDATE mcp_oauth SET client_info = ?, redirect_uri = ?, updated_at = ? WHERE server_id = ?")
      .run(clientInfo, redirectUri, now(), serverId);
  },
  saveDiscovery(db: Db, serverId: string, discovery: string): void {
    db.prepare("UPDATE mcp_oauth SET discovery = ?, updated_at = ? WHERE server_id = ?").run(discovery, now(), serverId);
  },
  saveTokens(db: Db, serverId: string, tokens: string, expiresAt: number | null, expectedVersion: number): boolean {
    return db.prepare(
      "UPDATE mcp_oauth SET tokens = ?, expires_at = ?, version = version + 1, updated_at = ? WHERE server_id = ? AND version = ?",
    ).run(tokens, expiresAt, now(), serverId, expectedVersion).changes > 0;
  },
  putPending(db: Db, p: { state: string; serverId: string; codeVerifier: string; createdAt: number }): void {
    db.transaction(() => {
      db.prepare("DELETE FROM mcp_oauth_pending WHERE server_id = ?").run(p.serverId);
      db.prepare("INSERT INTO mcp_oauth_pending (state, server_id, code_verifier, created_at) VALUES (?,?,?,?)")
        .run(p.state, p.serverId, p.codeVerifier, p.createdAt);
    })();
  },
};
const toTool = (r: Row): McpTool => ({
  serverId: r.server_id, name: r.name, kind: r.kind, spec: parse(r.spec_json, null),
});
const mcpTools = {
  upsert(db: Db, t: McpTool): void {
    db.prepare(
      `INSERT INTO mcp_tools (server_id, name, kind, spec_json) VALUES (?,?,?,?)
       ON CONFLICT(server_id, name) DO UPDATE SET kind = excluded.kind, spec_json = excluded.spec_json`,
    ).run(t.serverId, t.name, t.kind, json(t.spec));
  },
  get(db: Db, serverId: string, name: string): McpTool | undefined {
    const r = db.prepare("SELECT * FROM mcp_tools WHERE server_id = ? AND name = ?").get(serverId, name) as Row | undefined;
    return r && toTool(r);
  },
  list(db: Db, serverId: string): McpTool[] {
    return (db.prepare("SELECT * FROM mcp_tools WHERE server_id = ? ORDER BY name").all(serverId) as Row[]).map(toTool);
  },
  delete(db: Db, serverId: string, name: string): void {
    db.prepare("DELETE FROM mcp_tools WHERE server_id = ? AND name = ?").run(serverId, name);
  },
};
const mcpTokens = {
  issue(db: Db, botId: string): string {
    const token = randomBytes(32).toString("hex");
    db.prepare("INSERT INTO mcp_tokens (token, bot_id) VALUES (?,?)").run(token, botId);
    return token;
  },
  revoke(db: Db, token: string): void {
    db.prepare("DELETE FROM mcp_tokens WHERE token = ?").run(token);
  },
  botFor(db: Db, token: string): string | undefined {
    const r = db.prepare("SELECT bot_id FROM mcp_tokens WHERE token = ?").get(token) as Row | undefined;
    return r?.bot_id;
  },
};

// ---- skills ----
const toSkill = (r: Row): Skill => ({
  id: r.id, botId: r.bot_id, name: r.name, description: r.description, body: r.body, status: r.status,
  proposedRunId: r.proposed_run_id, createdAt: r.created_at, decidedAt: r.decided_at, decidedBy: r.decided_by,
});
const skills = {
  /**
   * Stores a `pending` skill. The `skill_proposed` audit row is written first, in the same
   * transaction. Refuses a name already pending or active for the bot, and more than `maxPending`.
   */
  propose(
    db: Db,
    s: { botId: string; name: string; description: string; body: string; runId: string | null; initiator: AuditEntry["initiator"] },
    maxPending: number,
  ): Skill {
    const id = randomUUID();
    return db.transaction(() => {
      const clash = db.prepare("SELECT status FROM skills WHERE bot_id = ? AND name = ? AND status IN ('pending', 'active')")
        .get(s.botId, s.name) as Row | undefined;
      if (clash) throw new SkillConflictError(`a skill named ${s.name} is already ${clash.status}; choose another name`);
      const pending = (db.prepare("SELECT COUNT(*) AS n FROM skills WHERE bot_id = ? AND status = 'pending'").get(s.botId) as Row).n;
      if (pending >= maxPending) throw new SkillConflictError(`this bot already has ${pending} pending skills (limit ${maxPending})`);
      audit.append(db, {
        ts: now(), botId: s.botId, runId: s.runId, actor: "bot", initiator: s.initiator, kind: "skill_proposed", tool: "propose_skill",
        args: { skillId: id, name: s.name, description: s.description, bodyBytes: Buffer.byteLength(s.body, "utf8") },
      });
      db.prepare(
        "INSERT INTO skills (id, bot_id, name, description, body, status, proposed_run_id, created_at) VALUES (?,?,?,?,?, 'pending', ?, ?)",
      ).run(id, s.botId, s.name, s.description, s.body, s.runId, now());
      return skills.get(db, id)!;
    })();
  },
  get(db: Db, id: string): Skill | undefined {
    const r = db.prepare("SELECT * FROM skills WHERE id = ?").get(id) as Row | undefined;
    return r && toSkill(r);
  },
  /** Oldest first, optionally filtered by status and bot. */
  list(db: Db, filter: { status?: SkillStatus; botId?: string } = {}): Skill[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.status) { where.push("status = ?"); params.push(filter.status); }
    if (filter.botId) { where.push("bot_id = ?"); params.push(filter.botId); }
    const sql = `SELECT * FROM skills${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, id`;
    return (db.prepare(sql).all(...params) as Row[]).map(toSkill);
  },
  /** The active skill `name` of `botId`, if any. */
  active(db: Db, botId: string, name: string): Skill | undefined {
    const r = db.prepare("SELECT * FROM skills WHERE bot_id = ? AND name = ? AND status = 'active'").get(botId, name) as Row | undefined;
    return r && toSkill(r);
  },
  /**
   * Human decision on a pending skill. Only the operator API calls this. The `skill_decided`
   * audit row is written first, in the same transaction; a skill that is no longer pending, or an
   * approval that would clash with an active name, throws `SkillConflictError` and writes nothing.
   */
  decide(db: Db, id: string, decision: "approve" | "reject", by: string): Skill {
    const status: SkillStatus = decision === "approve" ? "active" : "rejected";
    return db.transaction(() => {
      const s = skills.get(db, id);
      if (!s || s.status !== "pending") throw new SkillConflictError(`a skill está ${s?.status ?? "ausente"}, não pendente`);
      audit.append(db, {
        ts: now(), botId: s.botId, runId: null, actor: "operator", initiator: "manual", kind: "skill_decided", tool: "skill",
        args: { skillId: id, name: s.name }, decision: status,
      });
      try {
        db.prepare("UPDATE skills SET status = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'")
          .run(status, now(), by, id);
      } catch (err) {
        if ((err as { code?: string })?.code === "SQLITE_CONSTRAINT_UNIQUE") {
          throw new SkillConflictError(`o bot já tem uma skill ativa chamada ${s.name}`);
        }
        throw err;
      }
      return skills.get(db, id)!;
    })();
  },
};

/** The synchronous repos, for the atomic operations that call them inside one transaction. */
export const sqliteRepos = {
  bots, grants, globalPolicy, secretScopes, audit, runs, approvals, automations, automationRuns, mcpServers, mcpTools, mcpOAuth, mcpTokens, skills,
};
export type SqliteRepos = typeof sqliteRepos;

/** Turns a sync repo (first arg `db`) into its async shape. Private to this adapter. */
type Wrapped<R> = { [K in keyof R]: R[K] extends (db: Db, ...a: infer A) => infer T ? (...a: A) => Promise<T> : never };

/** Runs a sync read; a throw becomes a rejection. */
function attempt<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (e) {
    return Promise.reject(e);
  }
}

/** Wraps a sync repo (first arg `db`) into its async port shape. */
function wrap<R extends Record<string, unknown>>(repo: R, db: Db): Wrapped<R> {
  const out: Record<string, unknown> = {};
  for (const [k, fn] of Object.entries(repo)) {
    out[k] = (...a: unknown[]) => attempt(() => (fn as (...x: unknown[]) => unknown)(db, ...a));
  }
  return out as Wrapped<R>;
}

export function createSqliteStore(db: Db): Store {
  return {
    kind: "sqlite",
    bots: wrap(bots, db),
    grants: wrap(grants, db),
    globalPolicy: wrap(globalPolicy, db),
    secretScopes: wrap(secretScopes, db),
    audit: {
      ...wrap(audit, db),
      runMark: () => attempt(() =>
        String((db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM audit").get() as { n: number }).n)),
      toolCallsSince: (runId, mark) => attempt(() =>
        (db.prepare("SELECT COUNT(*) AS n FROM audit WHERE run_id = ? AND kind = 'tool_call' AND seq > ?")
          .get(runId, Number(mark)) as { n: number }).n),
    },
    runs: wrap(runs, db),
    approvals: wrap(approvals, db),
    automations: wrap(automations, db),
    automationRuns: wrap(automationRuns, db),
    mcpServers: wrap(mcpServers, db),
    mcpTools: wrap(mcpTools, db),
    mcpOAuth: wrap(mcpOAuth, db),
    mcpTokens: wrap(mcpTokens, db),
    skills: wrap(skills, db),
    atomic: createAtomicOps(db, sqliteRepos),
    close: () => {
      db.close();
      return Promise.resolve();
    },
  };
}
