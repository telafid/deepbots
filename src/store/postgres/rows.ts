import { randomUUID } from "node:crypto";
import type {
  Approval, AuditEntry, Automation, AutomationRun, Bot, McpOAuth, McpServer, McpTool, Run, Skill,
} from "../types.ts";
import { one, q, type Queryable, type Row } from "./sql.ts";

// Row mappers and statements shared by the store and the atomic operations. Same shapes as SQLite.

export const now = () => new Date().toISOString();
export const json = (v: unknown) => JSON.stringify(v ?? null);
export const parse = <T>(s: string | null | undefined, fallback: T): T => (s == null ? fallback : (JSON.parse(s) as T));

export const toBot = (r: Row): Bot => ({
  id: r.id, name: r.name, purpose: r.purpose, systemPrompt: r.system_prompt,
  model: r.model, subagents: parse(r.subagents_json, []), createdAt: r.created_at,
});
export const toAudit = (r: Row): AuditEntry => {
  const e: AuditEntry = {
    seq: r.seq, ts: r.ts, botId: r.bot_id, runId: r.run_id, actor: r.actor, initiator: r.initiator, kind: r.kind,
  };
  if (r.tool != null) e.tool = r.tool;
  if (r.args_json != null) e.args = JSON.parse(r.args_json);
  if (r.decision != null) e.decision = r.decision;
  if (r.reason != null) e.reason = r.reason;
  return e;
};
export const toRun = (r: Row): Run => ({
  id: r.id, botId: r.bot_id, threadId: r.thread_id, initiator: r.initiator, status: r.status,
  startedAt: r.started_at, finishedAt: r.finished_at, error: r.error,
});
export const toApproval = (r: Row): Approval => ({
  id: r.id, runId: r.run_id, botId: r.bot_id, tool: r.tool, args: parse(r.args_json, null),
  status: r.status, createdAt: r.created_at, decidedAt: r.decided_at, decidedBy: r.decided_by,
});
export const toAutomation = (r: Row): Automation => ({
  id: r.id, botId: r.bot_id, enabled: r.enabled, owner: r.owner,
  schedule: parse(r.schedule_json, null), message: r.message,
  toolsAllow: parse(r.tools_allow_json, []), session: r.session,
  delivery: parse(r.delivery_json, {}), limits: parse(r.limits_json, {}),
  nextRunAt: r.next_run_at, lastRunAt: r.last_run_at,
  consecutiveFailures: r.consecutive_failures, lastStatus: r.last_status,
});
export const toAutoRun = (r: Row): AutomationRun => ({
  id: r.id, automationId: r.automation_id, claimKey: r.claim_key, scheduledFor: r.scheduled_for,
  status: r.status, startedAt: r.started_at, finishedAt: r.finished_at, runId: r.run_id,
});
export const toServer = (r: Row): McpServer => ({
  id: r.id, name: r.name, kind: r.kind, scope: r.scope, url: r.url,
  authSecretRef: r.auth_secret_ref, auth: r.auth, createdAt: r.created_at,
});
export const toOAuth = (r: Row): McpOAuth => ({
  serverId: r.server_id, status: r.status, scopes: parse(r.scopes, null), clientInfo: r.client_info,
  redirectUri: r.redirect_uri, discovery: r.discovery, tokens: r.tokens, version: r.version,
  expiresAt: r.expires_at, connectedAt: r.connected_at, updatedAt: r.updated_at, lastError: r.last_error,
});
export const toTool = (r: Row): McpTool => ({ serverId: r.server_id, name: r.name, kind: r.kind, spec: parse(r.spec_json, null) });
export const toSkill = (r: Row): Skill => ({
  id: r.id, botId: r.bot_id, name: r.name, description: r.description, body: r.body, status: r.status,
  proposedRunId: r.proposed_run_id, createdAt: r.created_at, decidedAt: r.decided_at, decidedBy: r.decided_by,
});

const AUDIT_INSERT =
  "INSERT INTO audit (ts, bot_id, run_id, actor, initiator, kind, tool, args_json, decision, reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING seq";

/** Appends one audit row on `db` (a pool, or the client of the caller's transaction). Returns its seq. */
export async function appendAudit(db: Queryable, e: AuditEntry): Promise<number> {
  const r = await one<{ seq: number }>(db, AUDIT_INSERT, [
    e.ts, e.botId, e.runId, e.actor, e.initiator, e.kind, e.tool ?? null,
    e.args === undefined ? null : JSON.stringify(e.args), e.decision ?? null, e.reason ?? null,
  ]);
  return r!.seq;
}

export const getRun = async (db: Queryable, id: string): Promise<Run | undefined> => {
  const r = await one(db, "SELECT * FROM runs WHERE id = $1", [id]);
  return r && toRun(r);
};
export const getApproval = async (db: Queryable, id: string): Promise<Approval | undefined> => {
  const r = await one(db, "SELECT * FROM approvals WHERE id = $1", [id]);
  return r && toApproval(r);
};
export const getAutomation = async (db: Queryable, id: string): Promise<Automation | undefined> => {
  const r = await one(db, "SELECT * FROM automations WHERE id = $1", [id]);
  return r && toAutomation(r);
};
export const getSkill = async (db: Queryable, id: string): Promise<Skill | undefined> => {
  const r = await one(db, "SELECT * FROM skills WHERE id = $1", [id]);
  return r && toSkill(r);
};

/** Inserts `caps` for `botId`; an existing grant is kept as it is. */
export const insertGrants = async (db: Queryable, botId: string, caps: string[], by: string): Promise<void> => {
  for (const c of caps) {
    await q(db, "INSERT INTO grants (bot_id, capability, granted_at, granted_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [botId, c, now(), by]);
  }
};
export const deleteGrants = async (db: Queryable, botId: string, caps: string[]): Promise<void> => {
  for (const c of caps) await q(db, "DELETE FROM grants WHERE bot_id = $1 AND capability = $2", [botId, c]);
};

/** Claims `key`; false when it is already held. */
export async function insertClaim(db: Queryable, automationId: string, key: string, scheduledFor: number, kind: "slot" | "event"): Promise<boolean> {
  const r = await q(db,
    `INSERT INTO automation_runs (id, automation_id, claim_key, scheduled_for, status, started_at, kind)
     VALUES ($1,$2,$3,$4, 'claimed', $5, $6) ON CONFLICT (claim_key) DO NOTHING RETURNING id`,
    [randomUUID(), automationId, key, scheduledFor, now(), kind]);
  return r.length > 0;
}

export async function recordResult(db: Queryable, id: string, status: string, ok: boolean, at: number): Promise<void> {
  await q(db,
    `UPDATE automations SET last_run_at = $1, last_status = $2,
       consecutive_failures = CASE WHEN $3 THEN 0 ELSE consecutive_failures + 1 END WHERE id = $4`,
    [at, status, ok, id]);
}

export async function recordStatus(db: Queryable, id: string, status: string, at: number): Promise<void> {
  await q(db, "UPDATE automations SET last_run_at = $1, last_status = $2 WHERE id = $3", [at, status, id]);
}
