import { trace } from "@opentelemetry/api";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages";
import { createServer } from "node:http";
import { costCapturingFetch, recordCost, takeCost } from "../src/telemetry/cost.ts";
import { GenAiCallbackHandler } from "../src/telemetry/genai.ts";
import { truncate } from "../src/telemetry/text.ts";
import { startTelemetry, withBotContext } from "../src/telemetry/otel.ts";

describe("telemetry", () => {
  let exporter: InMemorySpanExporter;
  let telemetry: ReturnType<typeof startTelemetry>;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    telemetry = startTelemetry({ endpoint: "http://127.0.0.1:1", exporter });
  });
  afterEach(async () => { await telemetry.shutdown(); });

  it("stamps bot.id and deepbots.run_id on every span inside withBotContext", async () => {
    await withBotContext("b1", "r1", async () => {
      await telemetry.tracer.startActiveSpan("x", async (s) => {
        // Spans from other tracers (Task 5 uses trace.getTracer("deepbots")) are stamped too.
        trace.getTracer("deepbots").startSpan("execute_tool echo").end();
        s.end();
      });
    });
    await telemetry.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(spans.map((s) => s.name).sort()).toEqual(["execute_tool echo", "x"]);
    for (const s of spans) {
      expect(s.attributes["bot.id"]).toBe("b1");
      expect(s.attributes["deepbots.run_id"]).toBe("r1");
    }
    expect(spans[0].resource.attributes["service.name"]).toBe("deepbots");
  });

  it("leaves spans outside a bot context without bot.id", async () => {
    telemetry.tracer.startSpan("loose").end();
    await telemetry.forceFlush();
    expect(exporter.getFinishedSpans()[0].attributes["bot.id"]).toBeUndefined();
  });

  it("GenAiCallbackHandler emits a chat span with gen_ai attributes and bot.id", async () => {
    await withBotContext("b2", "r2", async () => {
      const model = new FakeListChatModel({ responses: ["hello"] });
      await model.invoke("hi", { callbacks: [new GenAiCallbackHandler()] });
    });
    await telemetry.forceFlush();
    const chat = exporter.getFinishedSpans().find((s) => s.attributes["gen_ai.operation.name"] === "chat");
    expect(chat).toBeDefined();
    expect(chat!.name).toMatch(/^chat /);
    expect(chat!.attributes["gen_ai.request.model"]).toBeTypeOf("string");
    expect(chat!.attributes["bot.id"]).toBe("b2");
  });

  it("totals() already counts the call when invoke resolves (handlers are awaited)", async () => {
    const counts = await Promise.all([0, 1, 2, 3].map(async (i) => {
      const handler = new GenAiCallbackHandler();
      await new FakeListChatModel({ responses: [`r${i}`] }).invoke("hi", { callbacks: [handler] });
      return handler.totals().llmCalls;
    }));
    expect(counts).toEqual([1, 1, 1, 1]);
  });

  it("a failed chat call records only the error name and a generic message, never the raw error text", async () => {
    const handler = new GenAiCallbackHandler();
    handler.handleChatModelStart({ id: ["x", "ChatOpenAI"] } as any, [], "run-1", undefined, { invocation_params: { model: "m" } });
    const err = new Error("401 invalid api key sk-live-raw-secret-123");
    err.name = "AuthenticationError";
    handler.handleLLMError(err, "run-1");
    await telemetry.forceFlush();
    const chat = exporter.getFinishedSpans().find((s) => s.name === "chat m")!;
    expect(chat.status.code).toBe(2);
    expect(chat.attributes["error.type"]).toBe("AuthenticationError");
    expect(JSON.stringify({ a: chat.attributes, s: chat.status, e: chat.events })).not.toContain("sk-live-raw-secret-123");
  });

  it("chat span carries masked input/output messages, usage and the gateway cost; totals sum them", async () => {
    const handler = new GenAiCallbackHandler({ secrets: ["sk-secret-xyz"] });
    const messages = [[
      new SystemMessage("be brief"),
      new HumanMessage("token is sk-secret-xyz"),
      new AIMessage({ content: "", tool_calls: [{ id: "c1", name: "ls", args: { path: "/" } }] }),
      new ToolMessage({ content: "a b", tool_call_id: "c1" }),
    ]];
    handler.handleChatModelStart({ id: ["x"] } as any, messages, "r1", undefined, { invocation_params: { model: "m" } });
    recordCost("chatcmpl-1", 0.0025);
    const out = new AIMessage({
      content: "done", id: "chatcmpl-1", response_metadata: { finish_reason: "stop", model_name: "m-2025" },
      usage_metadata: {
        input_tokens: 10, output_tokens: 4, total_tokens: 14,
        input_token_details: { cache_read: 3 }, output_token_details: { reasoning: 2 },
      },
    });
    handler.handleLLMEnd({ generations: [[{ text: "done", message: out } as any]] }, "r1");
    await telemetry.forceFlush();
    const a = exporter.getFinishedSpans().find((s) => s.name === "chat m")!.attributes;
    expect(JSON.parse(a["gen_ai.system_instructions"] as string)).toEqual([{ type: "text", content: "be brief" }]);
    expect(JSON.parse(a["gen_ai.input.messages"] as string)).toEqual([
      { role: "user", parts: [{ type: "text", content: "token is ***" }] },
      { role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "ls", arguments: { path: "/" } }] },
      { role: "tool", parts: [{ type: "tool_call_response", id: "c1", response: "a b" }] },
    ]);
    expect(JSON.parse(a["gen_ai.output.messages"] as string)).toEqual([
      { role: "assistant", parts: [{ type: "text", content: "done" }], finish_reason: "stop" },
    ]);
    expect(a).toMatchObject({
      "gen_ai.provider.name": "openai", "gen_ai.response.model": "m-2025", "gen_ai.response.id": "chatcmpl-1",
      "gen_ai.response.finish_reasons": ["stop"], "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 4,
      "gen_ai.usage.cache_read.input_tokens": 3, "gen_ai.usage.reasoning.output_tokens": 2, "gen_ai.usage.cost": 0.0025,
    });
    expect(handler.totals()).toEqual({ inputTokens: 10, outputTokens: 4, costUsd: 0.0025, llmCalls: 1, model: "m-2025" });
  });

  it("without a gateway cost the attribute is absent and costUsd is null; long text is masked, then cut", async () => {
    const handler = new GenAiCallbackHandler({ secrets: ["sk-secret-xyz"] });
    handler.handleChatModelStart({} as any, [[new HumanMessage("sk-secret-xyz " + "x".repeat(40_000))]], "r2", undefined, { invocation_params: { model: "n" } });
    handler.handleLLMEnd({ generations: [[{ text: "", message: new AIMessage({ content: "ok", id: "no-cost" }) } as any]] }, "r2");
    await telemetry.forceFlush();
    const a = exporter.getFinishedSpans().find((s) => s.name === "chat n")!.attributes;
    const input = a["gen_ai.input.messages"] as string;
    expect(input).not.toContain("sk-secret-xyz");
    expect(input).toMatch(/…\[truncated \d+ chars\]/);
    expect(() => JSON.parse(input)).not.toThrow();
    expect(input.length).toBeLessThan(32 * 1024 + 40);
    expect(a["gen_ai.usage.cost"]).toBeUndefined();
    expect(handler.totals().costUsd).toBeNull();
    expect(truncate("abcdef", 4)).toBe("abcd…[truncated 2 chars]");
  });

  it("costCapturingFetch records id -> cost from the header and leaves the body readable", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/json") {
        res.writeHead(200, { "content-type": "application/json", "x-litellm-response-cost": "0.0042" });
        res.end(JSON.stringify({ id: "chatcmpl-f1", choices: [] }));
      } else {
        res.writeHead(200, { "content-type": "text/event-stream", "x-litellm-response-cost": "0.1" });
        res.end("data: {\"id\":\"s1\"}\n\n");
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
      const res = await costCapturingFetch(`${base}/json`);
      expect(await res.json()).toEqual({ id: "chatcmpl-f1", choices: [] });
      expect(takeCost("chatcmpl-f1")).toBe(0.0042);
      const sse = await costCapturingFetch(`${base}/sse`);
      expect(await sse.text()).toContain("s1");
      expect(takeCost("s1")).toBeUndefined();
    } finally {
      server.close();
    }
  });
});

describe("safeMessages", () => {
  it("keeps the newest messages of a long conversation as valid JSON", async () => {
    const { safeMessages } = await import("../src/telemetry/text.ts");
    const msg = (i: number) => ({ role: "user", parts: [{ type: "text", content: `m${i} ${"x".repeat(3000)}` }] });
    const list = Array.from({ length: 40 }, (_, i) => msg(i));
    list.push({ role: "user", parts: [{ type: "text", content: "newest sk-SECRET" }] });
    const { json, omitted } = safeMessages(list, ["sk-SECRET"], 32 * 1024);
    const parsed = JSON.parse(json);
    expect(json.length).toBeLessThanOrEqual(32 * 1024);
    expect(omitted).toBeGreaterThan(0);
    expect(parsed[0].parts[0].content).toContain(`${omitted} older messages omitted`);
    expect(parsed.at(-1).parts[0].content).toBe("newest ***");
  });
});
