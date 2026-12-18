import { SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";
import { createMiddleware, ToolMessage, type AgentMiddleware } from "langchain";
import type { Store } from "../store/port.ts";
import type { AuditEntry } from "../store/types.ts";
import { safeText } from "../telemetry/text.ts";
import { maskSecrets } from "./mask.ts";

export type PolicyOptions = {
  store: Store;
  botId: string;
  runId: () => string;
  initiator: AuditEntry["initiator"];
  allowed: ReadonlySet<string>;
  secrets: () => string[];
  tracer?: Tracer;
  /** Actor stamped on audit rows. Default `bot`; the architect passes `architect`. */
  actor?: AuditEntry["actor"];
  /**
   * Rule that explains a refused call (e.g. `global_deny:shell`), for the `tool_denied` row. Only
   * the reason: `allowed` alone decides. Undefined, empty or a throw falls back to `not_granted`.
   */
  denialRule?: (tool: string) => string | undefined;
};

const RESULT_MAX = 2000;

const errorMessage = (toolCall: { id?: string; name: string }, content: string) =>
  new ToolMessage({ content, tool_call_id: toolCall.id ?? "", name: toolCall.name, status: "error" });

/**
 * Masked text of a tool result. Masks the raw value before serializing: JSON escaping would turn
 * a secret holding `"` or `\` into a string the mask no longer matches.
 */
const resultText = (r: unknown, secrets: string[]): string => {
  const content = (r as any)?.content;
  const masked = maskSecrets(content ?? r, secrets);
  if (typeof masked === "string") return masked;
  try { return JSON.stringify(masked); } catch { return String(masked); }
};

/**
 * Last zero-trust layer around every bot. It hides ungranted tools from the model, rejects
 * ungranted calls, writes the audit row before a tool runs (no audit row -> no tool run),
 * masks secrets in audit rows and span attributes, and opens an `execute_tool` span.
 */
export function policyMiddleware(opts: PolicyOptions): AgentMiddleware {
  const tracer = opts.tracer ?? trace.getTracer("deepbots");
  const entry = (e: Pick<AuditEntry, "kind" | "tool" | "args" | "decision" | "reason">): AuditEntry => ({
    ts: new Date().toISOString(), botId: opts.botId, runId: opts.runId(), actor: opts.actor ?? "bot", initiator: opts.initiator, ...e,
  });

  return createMiddleware({
    name: "DeepbotsPolicy",
    wrapModelCall: (req, handler) =>
      handler({ ...req, tools: (req.tools ?? []).filter((t: any) => opts.allowed.has(t?.name)) }),

    wrapToolCall: async (req, handler) => {
      const call = req.toolCall;
      const name = call.name;
      const secrets = opts.secrets();
      const mask = <T>(v: T): T => maskSecrets(v, secrets) as T;

      if (!opts.allowed.has(name)) {
        let reason = "not_granted";
        try { reason = mask(opts.denialRule?.(name) || reason); } catch { /* the denial does not depend on the reason */ }
        try {
          await opts.store.audit.append(entry({ kind: "tool_denied", tool: name, args: mask(call.args), decision: "denied", reason }));
        } catch {
          // Denial does not depend on the audit row; the call is rejected either way.
        }
        // A short span so denials show up in traces too (no args: they may hold secrets).
        const span = tracer.startSpan(`execute_tool ${name}`, {
          attributes: {
            "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, "bot.id": opts.botId, "deepbots.denied": true,
          },
        });
        if (call.id) span.setAttribute("gen_ai.tool.call.id", call.id);
        span.setStatus({ code: SpanStatusCode.ERROR, message: reason });
        span.end();
        return errorMessage(call, `Error: ${name} is not available to this bot.`);
      }

      return tracer.startActiveSpan(`execute_tool ${name}`, async (span) => {
        span.setAttributes({
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": name,
          "bot.id": opts.botId,
        });
        if (call.id) span.setAttribute("gen_ai.tool.call.id", call.id);
        span.setAttribute("gen_ai.tool.call.arguments", safeText(call.args ?? {}, secrets));
        try {
          // No row, no action: the tool runs only after this append resolved.
          try {
            await opts.store.audit.append(entry({ kind: "tool_call", tool: name, args: mask(call.args) }));
          } catch (err) {
            span.setStatus({ code: SpanStatusCode.ERROR, message: mask(`audit write failed: ${(err as Error).message}`) });
            return errorMessage(call, `Error: ${name} was not run because the audit log is unavailable.`);
          }

          let result: Awaited<ReturnType<typeof handler>>;
          try {
            result = await handler(req);
          } catch (err) {
            const msg = mask((err as Error)?.message ?? String(err));
            span.setStatus({ code: SpanStatusCode.ERROR, message: msg });
            span.setAttribute("gen_ai.tool.call.result", safeText(msg, secrets));
            await safeAppend(opts.store, entry({ kind: "tool_result", tool: name, decision: "error", reason: msg.slice(0, RESULT_MAX) }));
            throw err;
          }

          const isError = ToolMessage.isInstance(result) && result.status === "error";
          const full = resultText(result, secrets);
          span.setAttribute("gen_ai.tool.call.result", safeText(full, secrets));
          const text = full.slice(0, RESULT_MAX);
          if (isError) span.setStatus({ code: SpanStatusCode.ERROR, message: text.slice(0, 200) });
          await safeAppend(opts.store, entry({ kind: "tool_result", tool: name, decision: isError ? "error" : "ok", reason: text }));
          return result;
        } finally {
          span.end();
        }
      });
    },
  });
}

/** The result row is best effort: the tool already ran and its `tool_call` row exists. */
async function safeAppend(store: Store, e: AuditEntry): Promise<void> {
  try { await store.audit.append(e); } catch { /* tool_call row already recorded */ }
}
