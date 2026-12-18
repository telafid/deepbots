import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { createAgent, tool, ToolMessage } from "langchain";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { effectiveCapabilities, hostGitDenyPatterns, parseCapability, toolNamesFor } from "../src/policy/capabilities.ts";
import { maskSecrets } from "../src/policy/mask.ts";
import { policyMiddleware } from "../src/policy/middleware.ts";
import type { Store } from "../src/store/port.ts";
import { scriptedModel } from "./helpers/scripted-model.ts";
import { memStore } from "./helpers/store.ts";

const makeEcho = () => {
  const calls: unknown[] = [];
  const echo = tool(async ({ text }) => { calls.push(text); return `echo:${text}`; }, {
    name: "echo", description: "Echo text", schema: z.object({ text: z.string() }),
  });
  return { echo, calls };
};

const baseOpts = (store: Store, secrets: string[] = []) => ({
  store, botId: "b1", runId: () => "r1", initiator: "manual" as const,
  allowed: new Set(["echo"]), secrets: () => secrets,
});

/** Every audit row, oldest first. */
const auditRows = async (store: Store) => (await store.audit.list({ limit: 10_000 })).reverse();
const lastText = (out: any) => {
  const c = out.messages.at(-1)?.content;
  return typeof c === "string" ? c : JSON.stringify(c);
};

describe("capabilities", () => {
  const mcpToolsOf = (s: string) => (s === "s1" ? ["a", "b"] : []);

  it("intersects grant with toolsAllow and applies globalDeny", () => {
    const grant = ["fs.read", "shell", "mcp:s1/a", "mcp:s1/b"];
    expect(effectiveCapabilities({ grant, toolsAllow: ["fs.read", "mcp:s1/a"], globalDeny: [], mcpToolsOf })).toEqual(["fs.read", "mcp:s1/a"]);
    expect(effectiveCapabilities({ grant, toolsAllow: ["fs.read", "mcp:s1/a"], globalDeny: ["mcp:s1/*"], mcpToolsOf })).toEqual(["fs.read"]);
    expect(effectiveCapabilities({ grant: ["fs.write"], globalDeny: [], mcpToolsOf })).toEqual([]);
    expect(effectiveCapabilities({ grant: [], globalDeny: [], mcpToolsOf })).toEqual([]);
  });

  it("expands mcp wildcards before intersect and deny", () => {
    expect(effectiveCapabilities({ grant: ["mcp:s1/*"], globalDeny: ["mcp:s1/a"], mcpToolsOf })).toEqual(["mcp:s1/b"]);
    expect(effectiveCapabilities({ grant: ["mcp:s1/*"], toolsAllow: ["mcp:s1/a"], globalDeny: [], mcpToolsOf })).toEqual(["mcp:s1/a"]);
    expect(effectiveCapabilities({ grant: ["mcp:s1/*"], globalDeny: [], mcpToolsOf })).toEqual(["mcp:s1/a", "mcp:s1/b"]);
    expect(effectiveCapabilities({ grant: ["mcp:s1/a"], toolsAllow: ["mcp:s1/*"], globalDeny: [], mcpToolsOf })).toEqual(["mcp:s1/a"]);
  });

  it("a global mcp:<s>/* deny removes explicit tools of an external server (no stored tool list)", () => {
    // ext has no stored tools (R12), so expansion of the deny yields nothing; the prefix still applies.
    const grant = ["shell", "mcp:ext/search", "mcp:ext/fetch", "mcp:s1/a"];
    expect(effectiveCapabilities({ grant, globalDeny: ["mcp:ext/*"], mcpToolsOf })).toEqual(["shell", "mcp:s1/a"]);
    expect(effectiveCapabilities({ grant, toolsAllow: ["mcp:ext/search", "shell"], globalDeny: ["mcp:ext/*"], mcpToolsOf })).toEqual(["shell"]);
    // A deny on another server id that only shares a prefix does not match.
    expect(effectiveCapabilities({ grant: ["mcp:ext2/search"], globalDeny: ["mcp:ext/*"], mcpToolsOf })).toEqual(["mcp:ext2/search"]);
  });

  it("keeps the narrower host.git pattern and exposes deny patterns", () => {
    expect(effectiveCapabilities({ grant: ["host.git:*"], toolsAllow: ["host.git:github.com/x/*"], globalDeny: [], mcpToolsOf })).toEqual(["host.git:github.com/x/*"]);
    expect(effectiveCapabilities({ grant: ["host.git:github.com/x/*"], toolsAllow: ["host.git:*"], globalDeny: [], mcpToolsOf })).toEqual(["host.git:github.com/x/*"]);
    expect(effectiveCapabilities({ grant: ["host.git:github.com/x/*"], globalDeny: ["host.git:github.com/x/*"], mcpToolsOf })).toEqual([]);
    expect(effectiveCapabilities({ grant: ["host.git:github.com/x/*"], globalDeny: ["host.git:*"], mcpToolsOf })).toEqual([]);
    expect(hostGitDenyPatterns(["shell", "host.git:github.com/x/*", "mcp:s1/a", "host.git:gitlab.com/*"])).toEqual(["github.com/x/*", "gitlab.com/*"]);
  });

  it("rejects unknown capabilities", () => {
    expect(() => parseCapability("fs.exec")).toThrow();
    expect(() => parseCapability("mcp:noslash")).toThrow();
    expect(parseCapability("mcp:s1/*")).toEqual({ kind: "mcp", serverId: "s1", tool: "*" });
    expect(parseCapability("host.git:github.com/acme/*")).toEqual({ kind: "host.git", pattern: "github.com/acme/*" });
    expect(parseCapability("approval:execute")).toEqual({ kind: "approval", tool: "execute" });
  });

  it("maps built-in capabilities to tool names", () => {
    expect([...toolNamesFor(["fs.read", "fs.write", "shell", "todo", "subagents", "host.git:x/*"])].sort()).toEqual(
      ["edit_file", "execute", "git_clone", "git_pull", "glob", "grep", "ls", "read_file", "task", "write_file", "write_todos"],
    );
    expect(toolNamesFor([]).size).toBe(0);
  });
});

describe("maskSecrets", () => {
  it("deep-replaces secrets with ***", () => {
    expect(maskSecrets({ a: "token=abcd1234 ok" }, ["abcd1234"])).toEqual({ a: "token=*** ok" });
    expect(maskSecrets({ a: ["x abcd1234", { b: "abcd1234abcd1234" }], n: 3 }, ["abcd1234"])).toEqual({ a: ["x ***", { b: "******" }], n: 3 });
    expect(maskSecrets("abc", ["abc"])).toBe("abc"); // secrets shorter than 4 are ignored
  });
});

describe("policyMiddleware", () => {
  it("hides ungranted tools, denies hallucinated calls and the run continues", async () => {
    const { store } = memStore();
    const { echo, calls } = makeEcho();
    const model = scriptedModel([
      { toolCalls: [
        { name: "execute", args: { command: "ls" } },
        { name: "write_file", args: {} },
        { name: "task", args: {} },
        { name: "write_todos", args: {} },
      ] },
      { text: "done" },
    ]);
    const agent = createAgent({ model, tools: [echo], middleware: [policyMiddleware(baseOpts(store))] });
    const out = await agent.invoke({ messages: [{ role: "user", content: "go" }] });
    expect(lastText(out)).toBe("done");
    expect(model.seenTools[0]).toEqual(["echo"]);
    expect(calls).toEqual([]);
    const rows = await store.audit.list({ botId: "b1" });
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.kind === "tool_denied")).toBe(true);
    expect(rows.map((r) => r.tool).sort()).toEqual(["execute", "task", "write_file", "write_todos"]);
    const denials = out.messages.filter((m: any) => m.getType() === "tool");
    expect(denials.every((m: any) => m.status === "error")).toBe(true);
  });

  it("hides and blocks a registered tool that is not granted", async () => {
    const { store } = memStore();
    const { echo } = makeEcho();
    const otherRan: unknown[] = [];
    const other = tool(async () => { otherRan.push(1); return "x"; }, { name: "other", description: "o", schema: z.object({}) });
    const model = scriptedModel([{ toolCalls: [{ name: "other", args: {} }] }, { text: "done" }]);
    const agent = createAgent({ model, tools: [echo, other], middleware: [policyMiddleware(baseOpts(store))] });
    const out = await agent.invoke({ messages: [{ role: "user", content: "go" }] });
    expect(lastText(out)).toBe("done");
    expect(model.seenTools[0]).toEqual(["echo"]);
    expect(otherRan).toEqual([]);
    expect((await store.audit.list()).map((r) => [r.kind, r.tool])).toEqual([["tool_denied", "other"]]);
  });

  it("an empty grant shows the model no tools", async () => {
    const { store } = memStore();
    const { echo } = makeEcho();
    const model = scriptedModel([{ text: "done" }]);
    const agent = createAgent({ model, tools: [echo], middleware: [policyMiddleware({ ...baseOpts(store), allowed: new Set() })] });
    const out = await agent.invoke({ messages: [{ role: "user", content: "go" }] });
    expect(lastText(out)).toBe("done");
    expect(model.seenTools[0]).toEqual([]);
  });

  it("audits allowed calls with masked args before running the tool", async () => {
    const { store } = memStore();
    const { echo, calls } = makeEcho();
    const model = scriptedModel([{ toolCalls: [{ name: "echo", args: { text: "abcd1234" } }] }, { text: "done" }]);
    const agent = createAgent({ model, tools: [echo], middleware: [policyMiddleware(baseOpts(store, ["abcd1234"]))] });
    const out = await agent.invoke({ messages: [{ role: "user", content: "go" }] });
    expect(lastText(out)).toBe("done");
    expect(calls).toEqual(["abcd1234"]);
    const raw = await auditRows(store);
    expect(raw.map((r) => r.kind)).toEqual(["tool_call", "tool_result"]);
    expect(JSON.stringify(raw[0]!.args)).toContain("***");
    expect(JSON.stringify(raw[0]!.args)).not.toContain("abcd1234");
    expect(raw[1]!.decision).toBe("ok");
    expect(JSON.stringify(raw)).not.toContain("abcd1234");
  });

  it("masks a secret with quotes and backslashes inside non-string tool content", async () => {
    const { store } = memStore();
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    const secret = 'ab"cd\\ef9';
    const blocks = tool(async (_: { text: string }, cfg: any) => new ToolMessage({
      content: [{ type: "text", text: `token=${secret}` }], tool_call_id: cfg.toolCall.id, name: "echo",
    }), { name: "echo", description: "blocks", schema: z.object({ text: z.string() }) });
    const model = scriptedModel([{ toolCalls: [{ name: "echo", args: { text: "x" } }] }, { text: "done" }]);
    const agent = createAgent({ model, tools: [blocks], middleware: [policyMiddleware({ ...baseOpts(store, [secret]), tracer: provider.getTracer("t") })] });
    await agent.invoke({ messages: [{ role: "user", content: "go" }] });
    const result = (await auditRows(store)).find((r) => r.kind === "tool_result")!;
    const span = String(exporter.getFinishedSpans()[0]!.attributes["gen_ai.tool.call.result"]);
    for (const text of [result.reason, span]) {
      expect(text).toContain("token=***");
      expect(text).not.toContain("cd");
    }
  });

  it("does not run the tool when the audit insert throws", async () => {
    const { echo, calls } = makeEcho();
    const brokenStore = { audit: { append: () => Promise.reject(new Error("disk full")) } } as unknown as Store;
    const model = scriptedModel([{ toolCalls: [{ name: "echo", args: { text: "x" } }] }, { text: "done" }]);
    const agent = createAgent({ model, tools: [echo], middleware: [policyMiddleware(baseOpts(brokenStore))] });
    const out = await agent.invoke({ messages: [{ role: "user", content: "go" }] });
    expect(calls).toEqual([]);
    const tm = out.messages.find((m: any) => m.getType() === "tool") as any;
    expect(tm.status).toBe("error");
  });

  it("middleware: audit failure blocks the tool", async () => {
    const { store, failAuditInserts } = memStore();
    const { echo, calls } = makeEcho();
    const agent = createAgent({
      model: scriptedModel([
        { toolCalls: [{ name: "echo", args: { text: "first" } }] }, { text: "done" },
        { toolCalls: [{ name: "echo", args: { text: "second" } }] }, { text: "done" },
      ]),
      tools: [echo], middleware: [policyMiddleware(baseOpts(store))],
    });
    // Control: with a working audit log the granted tool runs after its row.
    await agent.invoke({ messages: [{ role: "user", content: "go" }] });
    expect(calls).toEqual(["first"]);
    expect((await store.audit.list()).filter((r) => r.kind === "tool_call")).toHaveLength(1);

    failAuditInserts(true);
    const out = await agent.invoke({ messages: [{ role: "user", content: "go" }] });
    failAuditInserts(false);
    expect(calls).toEqual(["first"]);
    const tm = out.messages.filter((m: any) => m.getType() === "tool").at(-1) as any;
    expect(tm.status).toBe("error");
    expect(String(tm.content)).toContain("audit log is unavailable");
    expect((await store.audit.list()).filter((r) => r.kind === "tool_call")).toHaveLength(1);
  });

  it("opens a short ERROR execute_tool span for a denied call", async () => {
    const { store } = memStore();
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    const { echo, calls } = makeEcho();
    const model = scriptedModel([{ toolCalls: [{ name: "rm_rf", args: { path: "/" } }] }, { text: "done" }]);
    const agent = createAgent({ model, tools: [echo], middleware: [policyMiddleware({ ...baseOpts(store), tracer: provider.getTracer("t") })] });
    await agent.invoke({ messages: [{ role: "user", content: "go" }] });
    expect(calls).toEqual([]);
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe("execute_tool rm_rf");
    expect(spans[0]!.attributes).toMatchObject({ "bot.id": "b1", "deepbots.denied": true, "gen_ai.tool.name": "rm_rf" });
    expect(spans[0]!.status.code).toBe(2); // SpanStatusCode.ERROR
  });

  it("opens an execute_tool span with masked values only", async () => {
    const { store } = memStore();
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    const failing = tool(async () => { throw new Error("bad token abcd1234"); }, {
      name: "echo", description: "fails", schema: z.object({ text: z.string() }),
    });
    const model = scriptedModel([{ toolCalls: [{ name: "echo", args: { text: "abcd1234" } }] }, { text: "done" }]);
    const agent = createAgent({ model, tools: [failing], middleware: [policyMiddleware({ ...baseOpts(store, ["abcd1234"]), tracer: provider.getTracer("t") })] });
    await agent.invoke({ messages: [{ role: "user", content: "go" }] }).catch(() => undefined);
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe("execute_tool echo");
    expect(spans[0].attributes).toMatchObject({ "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "echo", "bot.id": "b1" });
    expect(JSON.stringify({ a: spans[0].attributes, s: spans[0].status, e: spans[0].events })).not.toContain("abcd1234");
    const rows = await auditRows(store);
    expect(rows.map((r) => r.kind)).toEqual(["tool_call", "tool_result"]);
    expect(rows[1]!.decision).toBe("error");
    expect(rows[1]!.reason).toContain("***");
    expect(JSON.stringify(rows)).not.toContain("abcd1234");
  });
});
