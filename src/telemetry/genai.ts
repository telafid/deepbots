import { context, SpanKind, SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import type { Serialized } from "@langchain/core/load/serializable";
import type { LLMResult } from "@langchain/core/outputs";
import { takeCost } from "./cost.ts";
import { safeMessages, safeText } from "./text.ts";

/** GenAI semconv message part. */
export type GenAiPart =
  | { type: "text"; content: string }
  | { type: "tool_call"; id?: string; name: string; arguments: unknown }
  | { type: "tool_call_response"; id?: string; response: unknown };
export type GenAiMessage = { role: string; parts: GenAiPart[]; finish_reason?: string };

export type GenAiTotals = {
  inputTokens: number;
  outputTokens: number;
  /** `null` when the gateway reported no cost for any call. */
  costUsd: number | null;
  llmCalls: number;
  model: string | null;
};

const ROLES: Record<string, string> = { human: "user", ai: "assistant", system: "system", tool: "tool" };

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p: any) => (typeof p === "string" ? p : p?.type === "text" ? p.text ?? "" : "")).join("");
  }
  return "";
};

/** Converts a LangChain message (instance or plain object) to a GenAI semconv message. */
export function toGenAiMessage(m: any): GenAiMessage {
  const type: string = m?.type ?? m?._getType?.() ?? m?.role ?? "user";
  const role = ROLES[type] ?? type;
  const parts: GenAiPart[] = [];
  if (role === "tool") {
    parts.push({ type: "tool_call_response", id: m?.tool_call_id, response: textOf(m?.content) });
    return { role, parts };
  }
  const text = textOf(m?.content);
  if (text) parts.push({ type: "text", content: text });
  for (const tc of m?.tool_calls ?? []) parts.push({ type: "tool_call", id: tc?.id, name: tc?.name, arguments: tc?.args });
  return { role, parts };
}

/**
 * Turns LangChain chat-model runs into OpenTelemetry GenAI `chat <model>` spans. The runner opens
 * the parent `invoke_agent` span; `bot.id` comes from the active context via BotIdSpanProcessor.
 * Every text attribute is masked with the secret list, then cut to 32 KiB. One instance per run
 * segment: `totals()` sums the usage and gateway cost of the calls it saw.
 */
export class GenAiCallbackHandler extends BaseCallbackHandler {
  name = "deepbots-genai-otel";
  private readonly spans = new Map<string, { span: Span; model: string }>();
  private readonly secrets: () => string[];
  private sum = { inputTokens: 0, outputTokens: 0, cost: 0, costSeen: false, llmCalls: 0, model: null as string | null };

  constructor(opts: { secrets?: string[] | (() => string[]) } = {}) {
    // Awaited: LangChain otherwise runs handlers in a background queue, and the runner reads
    // totals() right after invoke resolves.
    super({ _awaitHandler: true });
    const s = opts.secrets;
    this.secrets = typeof s === "function" ? s : () => s ?? [];
  }

  totals(): GenAiTotals {
    const { inputTokens, outputTokens, cost, costSeen, llmCalls, model } = this.sum;
    return { inputTokens, outputTokens, costUsd: costSeen ? cost : null, llmCalls, model };
  }

  handleChatModelStart(
    llm: Serialized, messages: unknown, runId: string, parentRunId?: string,
    extraParams?: Record<string, any>,
  ): void {
    const inv = extraParams?.invocation_params ?? {};
    const model: string = inv.model ?? inv.model_name ?? (llm as any)?.kwargs?.model ?? "unknown";
    const parent = parentRunId ? this.spans.get(parentRunId)?.span : undefined;
    const ctx = parent ? trace.setSpan(context.active(), parent) : context.active();
    const span = trace.getTracer("deepbots").startSpan(`chat ${model}`, {
      kind: SpanKind.CLIENT,
      attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": model,
        "gen_ai.provider.name": "openai",
      },
    }, ctx);
    try {
      const flat: any[] = Array.isArray(messages) ? (messages as unknown[]).flat() : [];
      const converted = flat.map(toGenAiMessage);
      const system = converted.filter((m) => m.role === "system").flatMap((m) => m.parts);
      const input = converted.filter((m) => m.role !== "system");
      const secrets = this.secrets();
      if (system.length) span.setAttribute("gen_ai.system_instructions", safeText(system, secrets));
      if (input.length) {
        const { json, omitted } = safeMessages(input as any, secrets);
        span.setAttribute("gen_ai.input.messages", json);
        if (omitted) span.setAttribute("deepbots.input.messages_omitted", omitted);
      }
    } catch { /* attributes are best effort */ }
    this.spans.set(runId, { span, model });
  }

  handleLLMEnd(output: LLMResult, runId: string): void {
    const entry = this.spans.get(runId);
    if (!entry) return;
    const { span } = entry;
    this.spans.delete(runId);
    try {
      const gen: any = output.generations?.[0]?.[0];
      const msg: any = gen?.message;
      const meta: any = msg?.response_metadata ?? {};
      const finish: string | undefined = meta.finish_reason ?? gen?.generationInfo?.finish_reason;
      const responseModel: string | undefined = meta.model_name;
      const secrets = this.secrets();

      if (msg) {
        const out: GenAiMessage = { ...toGenAiMessage(msg), role: "assistant", ...(finish ? { finish_reason: finish } : {}) };
        span.setAttribute("gen_ai.output.messages", safeText([out], secrets));
      }
      if (finish) span.setAttribute("gen_ai.response.finish_reasons", [finish]);
      if (responseModel) span.setAttribute("gen_ai.response.model", responseModel);
      if (typeof msg?.id === "string") span.setAttribute("gen_ai.response.id", msg.id);

      const usage = msg?.usage_metadata ?? {};
      if (usage.input_tokens != null) span.setAttribute("gen_ai.usage.input_tokens", usage.input_tokens);
      if (usage.output_tokens != null) span.setAttribute("gen_ai.usage.output_tokens", usage.output_tokens);
      const cacheRead = usage.input_token_details?.cache_read;
      const reasoning = usage.output_token_details?.reasoning;
      if (cacheRead != null) span.setAttribute("gen_ai.usage.cache_read.input_tokens", cacheRead);
      if (reasoning != null) span.setAttribute("gen_ai.usage.reasoning.output_tokens", reasoning);

      const cost = takeCost(typeof msg?.id === "string" ? msg.id : meta.id);
      if (cost != null) span.setAttribute("gen_ai.usage.cost", cost);

      this.sum.llmCalls += 1;
      this.sum.inputTokens += usage.input_tokens ?? 0;
      this.sum.outputTokens += usage.output_tokens ?? 0;
      if (cost != null) { this.sum.cost += cost; this.sum.costSeen = true; }
      this.sum.model = responseModel ?? entry.model;
    } catch { /* attributes are best effort */ }
    span.end();
  }

  handleLLMError(err: Error, runId: string): void {
    const entry = this.spans.get(runId);
    if (!entry) return;
    const { span } = entry;
    // The raw LLM error can echo request data or keys: record only the error class and a generic
    // message (no recordException: it exports message and stack).
    const name = err?.name || "Error";
    span.setAttribute("error.type", name);
    span.setStatus({ code: SpanStatusCode.ERROR, message: `chat model call failed (${name})` });
    span.end();
    this.spans.delete(runId);
    this.sum.llmCalls += 1;
  }
}
