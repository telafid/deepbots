export type Bot = {
  id: string;
  name: string;
  purpose: string;
  systemPrompt: string;
  model: string;
  subagents: unknown[];
  createdAt: string;
};
export type NewBot = {
  /** Optional explicit id; must match `BOT_ID`. Defaults to a random UUID. */
  id?: string;
  name: string;
  purpose: string;
  systemPrompt: string;
  model: string;
  subagents?: unknown[];
};
export type AuditEntry = {
  /** Row sequence; set on rows read back from the table. */
  seq?: number;
  ts: string;
  botId: string | null;
  runId: string | null;
  actor: "bot" | "architect" | "operator" | "scheduler";
  initiator: "manual" | "scheduled" | "architect";
  kind:
    | "tool_call" | "tool_denied" | "tool_result" | "grant" | "revoke"
    | "approval" | "host_action" | "run_start" | "run_end"
    | "automation_skip" | "automation_error" | "automation_disabled" | "automation_delivery"
    | "memory_append"
    | "skill_proposed" | "skill_decided"
    | "event_received" | "event_rejected"
    | "mcp_oauth";
  tool?: string;
  args?: unknown;
  decision?: string;
  reason?: string;
};
export type RunStatus = "running" | "waiting_approval" | "ok" | "error" | "expired" | "denied";
export type Run = {
  id: string;
  botId: string;
  threadId: string;
  initiator: string;
  status: RunStatus;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
};
export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired";
export type Approval = {
  id: string;
  runId: string;
  botId: string;
  tool: string;
  args: unknown;
  status: ApprovalStatus;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
};
export type Automation = {
  id: string;
  botId: string;
  enabled: boolean;
  owner: string;
  schedule: unknown;
  message: string;
  toolsAllow: string[];
  session: string;
  delivery: unknown;
  limits: unknown;
  nextRunAt: number | null;
  lastRunAt: number | null;
  consecutiveFailures: number;
  lastStatus: string | null;
};
export type NewAutomation = Omit<
  Automation, "id" | "enabled" | "nextRunAt" | "lastRunAt" | "consecutiveFailures" | "lastStatus"
> & { enabled?: boolean; nextRunAt?: number | null };
export type McpAuth = "none" | "secret" | "oauth";
export type McpServer = {
  id: string;
  name: string;
  kind: "hosted" | "external";
  scope: string;
  url: string | null;
  authSecretRef: string | null;
  auth: McpAuth;
  createdAt: string;
};
export type NewMcpServer = Omit<McpServer, "id" | "createdAt" | "url" | "authSecretRef" | "auth"> & {
  /** Optional explicit id; must match `MCP_SERVER_ID`. Defaults to a random UUID. */
  id?: string;
  url?: string | null;
  authSecretRef?: string | null;
  /** Defaults to `secret` when `authSecretRef` is set, else `none`. */
  auth?: McpAuth;
  /** The scopes asked at login; only meaningful with `auth: "oauth"`. */
  oauthScopes?: string[];
};
export type McpOAuthStatus = "login_required" | "connected" | "expired" | "error";
/**
 * The OAuth state of one external server. `clientInfo`, `tokens` and the pending `codeVerifier`
 * are opaque sealed strings: the store never sees the key.
 */
export type McpOAuth = {
  serverId: string; status: McpOAuthStatus; scopes: string[] | null;
  clientInfo: string | null; redirectUri: string | null; discovery: string | null;
  tokens: string | null; version: number; expiresAt: number | null;
  connectedAt: string | null; updatedAt: string; lastError: string | null;
};
export type McpTool = { serverId: string; name: string; kind: "http" | "script"; spec: unknown };
export type AutomationRun = {
  id: string; automationId: string; claimKey: string; scheduledFor: number;
  status: string; startedAt: string | null; finishedAt: string | null; runId: string | null;
};
export type SkillStatus = "pending" | "active" | "rejected";
/** A reusable procedure a bot proposed. Text only: it never grants a capability. */
export type Skill = {
  id: string;
  botId: string;
  name: string;
  description: string;
  body: string;
  status: SkillStatus;
  proposedRunId: string | null;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
};

/** Explicit bot ids double as workspace dir names, so they stay short and simple. */
export const BOT_ID = /^[a-z0-9-]{1,40}$/;
/** Server ids prefix tool names as `<serverId>_<tool>`, so they stay short and simple. */
export const MCP_SERVER_ID = /^[a-z0-9-]{1,40}$/;
/** The one place the claim key format lives: one slot per automation per minute. */
export const claimKey = (automationId: string, scheduledFor: number): string =>
  `${automationId}:${Math.floor(scheduledFor / 60000)}`;
/** Claim key of one inbound event run. Events are not minute slots: each run gets its own key. */
export const eventClaimKey = (automationId: string, runId: string): string => `${automationId}:event:${runId}`;
