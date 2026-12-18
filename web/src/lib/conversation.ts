import type { AuditEntry, RunStatus, RunUsage } from "./types.ts";

export type ToolState = "running" | "ok" | "error" | "denied";

export type ToolStep = {
  tool: string;
  args: unknown;
  result?: string;
  state: ToolState;
  ts: string;
  /** Set on a `connect_mcp_server` result that registered an OAuth server: the chat shows its connect card. */
  oauthServerId?: string;
};

export type Turn = {
  runId: string;
  /** Who started the run: only `manual` runs carry an operator message. */
  initiator: AuditEntry["initiator"];
  message?: string;
  status: RunStatus;
  reply?: string;
  error?: string;
  tools: ToolStep[];
  usage?: RunUsage;
  startedAt: string;
  endedAt?: string;
  /** Start of the segment in progress (resumes restart the clock). */
  segmentStartedAt: string;
  /** Pending approval id while the run waits on the operator. */
  approvalId?: string;
  approvalTool?: string;
  approvalArgs?: unknown;
  /** Operator decisions already taken on this run, in order. */
  decisions: Array<{ decision: string; tool?: string; ts: string }>;
};

const END_STATUS: Record<string, RunStatus> = {
  ok: "ok", error: "error", waiting_approval: "waiting_approval", expired: "expired", denied: "denied",
};

/** The server id of a `connect_mcp_server` result with `auth: "oauth"`, else undefined. */
function oauthServerOf(tool: string | undefined, reason: string | undefined): string | undefined {
  if (tool !== "connect_mcp_server" || !reason) return undefined;
  try {
    const r = JSON.parse(reason) as { serverId?: unknown; auth?: unknown } | null;
    return r && r.auth === "oauth" && typeof r.serverId === "string" ? r.serverId : undefined;
  } catch {
    return undefined;
  }
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function addUsage(prev: RunUsage | undefined, raw: unknown): RunUsage | undefined {
  if (!raw || typeof raw !== "object") return prev;
  const a = raw as Record<string, unknown>;
  const cost = typeof a.costUsd === "number" ? a.costUsd : null;
  const next: RunUsage = {
    inputTokens: num(a.inputTokens),
    outputTokens: num(a.outputTokens),
    costUsd: cost,
    llmCalls: num(a.llmCalls),
    toolCalls: num(a.toolCalls),
    durationMs: num(a.durationMs),
    model: typeof a.model === "string" ? a.model : undefined,
  };
  if (!prev) return next;
  return {
    inputTokens: prev.inputTokens + next.inputTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    costUsd: prev.costUsd === null && next.costUsd === null ? null : (prev.costUsd ?? 0) + (next.costUsd ?? 0),
    llmCalls: prev.llmCalls + next.llmCalls,
    toolCalls: prev.toolCalls + next.toolCalls,
    durationMs: prev.durationMs + next.durationMs,
    model: next.model ?? prev.model,
  };
}

/**
 * Builds chat turns from audit rows (any order). One turn per runId, oldest first.
 * A run may span several segments (run_start … run_end waiting_approval, approval,
 * run_start … run_end ok); usage and duration are summed over segments, so time spent
 * waiting on the operator does not count as work.
 */
/**
 * Kinds that belong to the bot's own run. Other rows can carry this bot's id with another
 * agent's runId (the architect's `grant` rows name the target bot), so they never open a turn.
 */
const RUN_KINDS = new Set<AuditEntry["kind"]>(["run_start", "run_end", "tool_call", "tool_result", "tool_denied", "approval"]);

export function buildConversation(entries: readonly AuditEntry[]): Turn[] {
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  const turns = new Map<string, Turn>();

  for (const e of sorted) {
    if (!e.runId || !RUN_KINDS.has(e.kind)) continue;
    let t = turns.get(e.runId);
    if (!t) {
      t = { runId: e.runId, initiator: e.initiator, status: "running", tools: [], startedAt: e.ts, segmentStartedAt: e.ts, decisions: [] };
      turns.set(e.runId, t);
    }
    switch (e.kind) {
      case "run_start": {
        const msg = (e.args as { message?: unknown } | undefined)?.message;
        if (t.message === undefined && typeof msg === "string") {
          t.message = msg;
          t.initiator = e.initiator;
        }
        t.status = "running";
        t.segmentStartedAt = e.ts;
        t.endedAt = undefined;
        t.error = undefined;
        t.approvalId = undefined;
        t.approvalTool = undefined;
        t.approvalArgs = undefined;
        break;
      }
      case "tool_call":
        t.tools.push({ tool: e.tool ?? "?", args: e.args, state: "running", ts: e.ts });
        break;
      case "tool_result": {
        const open = t.tools.find((s) => s.state === "running" && s.tool === e.tool);
        const state: ToolState = e.decision === "error" ? "error" : "ok";
        const oauthServerId = oauthServerOf(e.tool, e.reason);
        if (open) {
          open.state = state;
          open.result = e.reason;
          if (oauthServerId) open.oauthServerId = oauthServerId;
        } else {
          t.tools.push({ tool: e.tool ?? "?", args: e.args, result: e.reason, state, ts: e.ts, ...(oauthServerId ? { oauthServerId } : {}) });
        }
        break;
      }
      case "tool_denied":
        t.tools.push({ tool: e.tool ?? "?", args: e.args, result: e.reason, state: "denied", ts: e.ts });
        break;
      case "approval":
        if (e.decision === "requested") {
          t.approvalId = e.reason;
          t.approvalTool = e.tool;
          t.approvalArgs = e.args;
        } else if (e.decision) {
          t.decisions.push({ decision: e.decision, tool: e.tool, ts: e.ts });
          t.approvalId = undefined;
        }
        break;
      case "run_end": {
        t.status = END_STATUS[e.decision ?? ""] ?? "error";
        t.endedAt = e.ts;
        t.usage = addUsage(t.usage, e.args);
        // A finished run leaves no tool running (its result row may be missing).
        if (t.status !== "waiting_approval") {
          for (const s of t.tools) if (s.state === "running") s.state = "error";
        }
        if (t.status === "ok") t.reply = e.reason;
        else if (t.status === "error") t.error = e.reason || "Erro sem mensagem.";
        else if (t.status === "waiting_approval" && e.reason) t.approvalId = e.reason;
        break;
      }
      default:
        break;
    }
  }
  return [...turns.values()];
}
