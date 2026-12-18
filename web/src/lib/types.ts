/** Shapes from the deepbots operator API (Contrato B). */

export const ARCHITECT_ID = "architect";

export type Agent = {
  id: string;
  name: string;
  purpose: string;
  model?: string;
  createdAt?: string;
};

export type AuditKind =
  | "tool_call" | "tool_denied" | "tool_result" | "grant" | "revoke"
  | "approval" | "host_action" | "run_start" | "run_end"
  | "automation_skip" | "automation_error" | "automation_disabled" | "automation_delivery"
  | "memory_append" | "skill_proposed" | "skill_decided" | "event_received" | "event_rejected"
  | "mcp_oauth";

export type AuditEntry = {
  seq: number;
  ts: string;
  botId: string | null;
  runId: string | null;
  actor: "bot" | "architect" | "operator" | "scheduler";
  initiator: "manual" | "scheduled" | "architect";
  kind: AuditKind;
  tool?: string;
  args?: unknown;
  decision?: string;
  reason?: string;
};

export type RunUsage = {
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  llmCalls: number;
  toolCalls: number;
  durationMs: number;
  model?: string;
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

export type Approval = {
  id: string;
  runId: string;
  botId: string;
  tool: string;
  args: unknown;
  status: "pending" | "approved" | "rejected" | "expired";
  createdAt: string;
};

export type Schedule =
  | { kind: "at"; at: string }
  | { kind: "every"; everyMs: number }
  | { kind: "cron"; expr: string; tz: string }
  | { kind: "event"; source: string; secretRef?: string };

export type Automation = {
  id: string;
  botId: string;
  enabled: boolean;
  schedule: Schedule;
  message: string;
  toolsAllow?: string[];
  session?: string;
  delivery?: { mode?: string; url?: string };
  consecutiveFailures?: number;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: string | null;
};

export type AgentDetail = { bot: Agent; grants: string[] };

export type SkillStatus = "pending" | "active" | "rejected";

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

export type MemoryDoc = { botId: string; content: string; bytes: number; maxBytes: number };

export type SimulationRequest = {
  botId: string;
  tool?: string;
  capability?: string;
  add?: string[];
  remove?: string[];
  toolsAllow?: string[];
};

export type Simulation = {
  botId: string;
  runnable: boolean;
  problems: string[];
  grant: string[];
  effective: string[];
  tools: string[];
  gated: string[];
  decision?: {
    decision: "allowed" | "denied";
    rule: string | null;
    capabilities: string[];
    target: string;
    kind: "tool" | "capability";
  };
};

export type McpAuth = "none" | "secret" | "oauth";
export type McpOAuthStatus = "login_required" | "connected" | "expired" | "error";

/** One MCP server on the "Conexões" screen (`GET /api/mcp-servers`). Never carries a token. */
export type McpServerView = {
  id: string;
  name: string;
  kind: "hosted" | "external";
  scope: string;
  host: string | null;
  auth: McpAuth;
  /** The secret's name for `auth: "secret"`, never its value. */
  secretName: string | null;
  status: McpOAuthStatus | null;
  connectedAt: string | null;
  expiresAt: number | null;
  /** Hosted servers only. */
  toolCount: number | null;
  /** Bots whose grant holds a capability `mcp:<id>/...`. */
  bots: string[];
};

export type OAuthStart = { authorizationUrl: string; authorizationHost: string };
