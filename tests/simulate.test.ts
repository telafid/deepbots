import { createAgent, tool } from "langchain";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildApp } from "../src/api/server.ts";
import { runCli } from "../src/cli/main.ts";
import { effectiveCapabilities } from "../src/policy/capabilities.ts";
import { policyMiddleware } from "../src/policy/middleware.ts";
import { denialRule, simulatePolicy } from "../src/policy/simulate.ts";
import { memStore, testSecretCache } from "./helpers/store.ts";
import { scriptedModel } from "./helpers/scripted-model.ts";

const mcpToolsOf = (s: string) => (s === "s1" ? ["a", "b"] : s === "my_srv" ? ["x_y"] : []);
const sim = (o: Partial<Parameters<typeof simulatePolicy>[0]>) => simulatePolicy({ grant: [], globalDeny: [], mcpToolsOf, ...o });

describe("simulatePolicy", () => {
  it("an empty grant allows nothing", () => {
    const r = sim({});
    expect(r.effective).toEqual([]);
    expect(r.tools).toEqual([]);
    for (const t of ["read_file", "execute", "git_clone", "s1_a", "task"]) {
      expect(sim({ tool: t }).decision).toMatchObject({ decision: "denied", rule: "not_granted" });
    }
    expect(sim({ capability: "shell" }).decision).toMatchObject({ decision: "denied", rule: "not_granted" });
    expect(sim({ capability: "host.git:github.com/*" }).decision).toMatchObject({ decision: "denied", rule: "not_granted" });
  });

  it("global deny wins over the grant and names the deny entry", () => {
    const grant = ["shell", "mcp:s1/*", "host.git:github.com/org/*"];
    const globalDeny = ["shell", "mcp:s1/a", "host.git:github.com/*"];
    expect(sim({ grant, globalDeny, tool: "execute" }).decision).toMatchObject({ decision: "denied", rule: "global_deny:shell" });
    expect(sim({ grant, globalDeny, tool: "s1_a" }).decision).toMatchObject({ decision: "denied", rule: "global_deny:mcp:s1/a" });
    expect(sim({ grant, globalDeny, tool: "s1_b" }).decision).toMatchObject({ decision: "allowed", rule: null });
    expect(sim({ grant, globalDeny, tool: "git_clone" }).decision).toMatchObject({ decision: "denied", rule: "global_deny:host.git:github.com/*" });
    expect(sim({ grant, globalDeny }).tools).toEqual(["s1_b"]);
  });

  it("toolsAllow narrows, and fs.write without fs.read has its own rule", () => {
    const grant = ["fs.read", "fs.write", "shell", "host.git:github.com/*"];
    const toolsAllow = ["fs.read", "host.git:github.com/org/*"];
    expect(sim({ grant, toolsAllow, tool: "execute" }).decision).toMatchObject({ decision: "denied", rule: "narrowed_by_toolsAllow" });
    expect(sim({ grant, toolsAllow, tool: "write_file" }).decision).toMatchObject({ decision: "denied", rule: "narrowed_by_toolsAllow" });
    expect(sim({ grant, toolsAllow, tool: "read_file" }).decision).toMatchObject({ decision: "allowed" });
    // A narrower host.git pattern still unlocks git_clone; the broader capability is narrowed.
    expect(sim({ grant, toolsAllow, tool: "git_clone" }).decision).toMatchObject({ decision: "allowed" });
    expect(sim({ grant, toolsAllow, capability: "host.git:github.com/*" }).decision).toMatchObject({ rule: "narrowed_by_toolsAllow" });
    expect(sim({ grant: ["fs.write"], tool: "write_file" }).decision).toMatchObject({ decision: "denied", rule: "fs.write_requires_fs.read" });
    expect(sim({ grant: ["fs.read", "fs.write"], globalDeny: ["fs.read"], tool: "write_file" }).decision)
      .toMatchObject({ rule: "fs.write_requires_fs.read" });
  });

  it("reports approval gates and matches MCP names without splitting on _", () => {
    const r = sim({ grant: ["shell", "approval:execute", "mcp:my_srv/*"], tool: "execute" });
    expect(r.decision).toMatchObject({ decision: "allowed", rule: "approval_required" });
    expect(r.gated).toEqual(["execute"]);
    expect(sim({ grant: ["mcp:my_srv/*"], tool: "my_srv_x_y" }).decision).toMatchObject({ decision: "allowed", capabilities: ["mcp:my_srv/x_y"] });
  });

  it("the run's caps as toolsAllow reproduce the runtime reasons", () => {
    const grant = ["fs.write", "shell", "mcp:s1/*"];
    const globalDeny = ["mcp:s1/b"];
    const caps = effectiveCapabilities({ grant, toolsAllow: ["shell"], globalDeny, mcpToolsOf });
    expect(effectiveCapabilities({ grant, toolsAllow: caps, globalDeny, mcpToolsOf })).toEqual(caps);
    const input = { grant, globalDeny, toolsAllow: caps, mcpToolsOf };
    expect(denialRule("write_file", input)).toBe("fs.write_requires_fs.read");
    expect(denialRule("s1_a", input)).toBe("narrowed_by_toolsAllow");
    expect(denialRule("s1_b", input)).toBe("global_deny:mcp:s1/b");
    expect(denialRule("execute", input)).toBeUndefined();
  });
});

describe("POST /api/policy/simulate", () => {
  const TOKEN = "tok-sim";
  const setup = async () => {
    const { store } = memStore();
    await store.bots.create({ id: "b1", name: "B1", purpose: "p", systemPrompt: "s", model: "" });
    await store.grants.add("b1", ["fs.read"], "test");
    await store.globalPolicy.add("shell");
    const app = buildApp({ secretCache: testSecretCache(["sup3rs3cret"]), store, runner: { run: async () => ({ runId: "r", status: "ok" }), resume: async () => ({ runId: "r", status: "ok" }) } as any, apiToken: TOKEN });
    const post = (b: unknown) => app.request("/api/policy/simulate", {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(b),
    });
    return { store, app, post };
  };

  it("agrees with the runtime on task and on subagents the grant no longer covers", async () => {
    const { store, post } = await setup();
    await store.grants.add("b1", ["subagents", "shell"], "test");
    // b1 declares no subagents: the factory never builds task.
    const none = await (await post({ botId: "b1", tool: "task" })).json() as any;
    expect(none.decision).toMatchObject({ decision: "denied", rule: "no_subagents_declared" });
    expect(none.tools).not.toContain("task");
    await store.bots.create({ id: "b2", name: "B2", purpose: "p", systemPrompt: "s", model: "",
      subagents: [{ name: "sh", description: "d", systemPrompt: "p", capabilities: ["fs.read"] }] });
    await store.grants.add("b2", ["subagents", "fs.read"], "test");
    const ok = await (await post({ botId: "b2", tool: "task" })).json() as any;
    expect(ok).toMatchObject({ runnable: true, decision: { decision: "allowed" } });
    // Removing fs.read breaks the subagent: buildBotAgent would throw, so nothing is allowed.
    const broken = await (await post({ botId: "b2", tool: "task", remove: ["fs.read"] })).json() as any;
    expect(broken).toMatchObject({ runnable: false, decision: { decision: "denied", rule: "subagents_not_covered" } });
    expect(broken.problems[0]).toContain("sh");
  });

  it("a what-if add does not persist anything", async () => {
    const { store, post } = await setup();
    const before = { grants: await store.grants.list("b1"), audit: await store.audit.feedHead() };
    const res = await post({ botId: "b1", tool: "write_file", add: ["fs.write", "shell"] });
    expect(res.status).toBe(200);
    const j = await res.json() as any;
    expect(j.persisted).toBe(false);
    expect(j.grant).toEqual(["fs.read", "fs.write", "shell"]);
    expect(j.decision).toMatchObject({ decision: "allowed", kind: "tool" });
    const shell = await (await post({ botId: "b1", capability: "shell", add: ["shell"] })).json() as any;
    expect(shell.decision).toMatchObject({ decision: "denied", rule: "global_deny:shell" });
    expect(await store.grants.list("b1")).toEqual(before.grants);
    expect(await store.audit.feedHead()).toEqual(before.audit);
  });

  it("rejects invalid input with a 400 and an unknown bot with a 404", async () => {
    const { post } = await setup();
    expect((await post({ botId: "b1", add: ["nope"] })).status).toBe(400);
    expect((await post({ botId: "b1", capability: "bad cap" })).status).toBe(400);
    expect((await post({ botId: "b1", tool: "x", capability: "shell" })).status).toBe(400);
    expect((await post({})).status).toBe(400);
    expect((await post({ botId: "ghost" })).status).toBe(404);
  });

  it("the CLI sends repeated --add as a list and picks tool or capability", async () => {
    const sent: any[] = [];
    const io = {
      url: "http://x", token: "t", out: () => {}, err: () => {},
      fetch: (async (_u: string, init: any) => { sent.push(JSON.parse(init.body)); return new Response("{}"); }) as any,
    };
    expect(await runCli(["simulate", "b1", "execute", "--add", "shell", "--add", "fs.read,todo", "--remove", "fs.write"], io)).toBe(0);
    expect(await runCli(["simulate", "b1", "shell"], io)).toBe(0);
    expect(sent).toEqual([
      { botId: "b1", tool: "execute", add: ["shell", "fs.read", "todo"], remove: ["fs.write"] },
      { botId: "b1", capability: "shell" },
    ]);
  });
});

describe("default gate resolver", () => {
  it("gates like the factory: a gate on a name the bot cannot see remaps to MCP tools", () => {
    const r = simulatePolicy({ grant: ["approval:execute", "mcp:s1/*"], globalDeny: [], mcpToolsOf: (s) => (s === "s1" ? ["execute"] : []) });
    expect(r.gated).toEqual(["s1_execute"]);
  });
});

describe("tool_denied reason", () => {
  const echo = tool(async () => "ok", { name: "echo", description: "e", schema: z.object({}) });
  const run = async (denial?: (t: string) => string | undefined) => {
    const { store } = memStore();
    const model = scriptedModel([{ toolCalls: [{ name: "echo", args: {} }] }, { text: "done" }]);
    const agent = createAgent({
      model, tools: [echo],
      middleware: [policyMiddleware({ store, botId: "b1", runId: () => "r1", initiator: "manual", allowed: new Set(), secrets: () => [], denialRule: denial })],
    });
    const out = await agent.invoke({ messages: [{ role: "user", content: "go" }] });
    const rows = (await store.audit.list({ limit: 10_000 })).reverse().map((r) => ({ kind: r.kind, reason: r.reason }));
    const toolMsg = out.messages.find((m: any) => m.status === "error");
    return { rows, toolMsg };
  };

  it("carries the specific rule and still rejects when the rule lookup throws", async () => {
    const a = await run(() => "global_deny:shell");
    expect(a.rows).toEqual([{ kind: "tool_denied", reason: "global_deny:shell" }]);
    expect(String(a.toolMsg?.content)).toContain("not available");
    const b = await run(() => { throw new Error("boom"); });
    expect(b.rows).toEqual([{ kind: "tool_denied", reason: "not_granted" }]);
    expect(String(b.toolMsg?.content)).toContain("not available");
  });
});
