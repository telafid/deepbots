import { mkdtempSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trace } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";
import { APPROVAL_GATED, registerArchitect } from "../src/architect/agent.ts";
import { loadConfig } from "../src/config/env.ts";
import { HostExecutor } from "../src/host/actions.ts";
import { createCheckpointer, type FactoryDeps } from "../src/bots/factory.ts";
import { BotRunner } from "../src/bots/runner.ts";
import { serverVisible } from "../src/mcp/hosted.ts";
import type { SandboxProvider } from "../src/sandbox/provider.ts";
import { memStore, testSecretCache } from "./helpers/store.ts";
import { scriptedModel, type ScriptedModel, type ScriptedTurn } from "./helpers/scripted-model.ts";

const noSandbox: SandboxProvider = {
  async get() { throw new Error("no sandbox in architect tests"); },
  async stop() {},
  async destroy() {},
  async stopIdle() { return []; },
};

const call = (name: string, args: object): ScriptedTurn => ({ toolCalls: [{ name, args }] });

function setup(opts: { approval?: boolean; maxSteps?: number; allowLocalHttpMcp?: boolean; oauthEnabled?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deepbots-architect-"));
  const cfg = loadConfig({ DEEPBOTS_DATA_DIR: dir, MODEL_NAME: "test-model" });
  const { store, coordination } = memStore();
  const env: NodeJS.ProcessEnv = {};
  const checkpointer = createCheckpointer(cfg);
  /** A runner whose architect uses `model`; each call is a fresh process-like setup on the same db. */
  const runner = (model: ScriptedModel) => {
    const deps: FactoryDeps = {
    secretCache: testSecretCache(),
      store, coordination, cfg, env, sandboxes: noSandbox,
      host: new HostExecutor({ secretCache: testSecretCache(), store, dataDir: cfg.dataDir, env }),
      model: () => model,
      checkpointer,
      tracer: trace.getTracer("test"),
      maxSteps: opts.maxSteps,
    };
    registerArchitect(deps, {
      architectRequireApproval: opts.approval ?? true,
      allowLocalHttpMcp: opts.allowLocalHttpMcp,
      oauthEnabled: opts.oauthEnabled ?? true,
      idSuffix: () => "abcd",
    });
    return new BotRunner(deps);
  };
  const chat = (turns: ScriptedTurn[]) => {
    const model = scriptedModel(turns);
    return { model, out: runner(model).run("architect", { message: "do it", initiator: "manual" }) };
  };
  /** Newest `tool_result` row of an architect tool. */
  const result = async (tool: string) => (await store.audit.list({ botId: "architect", limit: 500 })).find((e) => e.kind === "tool_result" && e.tool === tool);
  return { cfg, store, env, runner, chat, result };
}

const newBot = call("create_bot", { name: "Daily Reporter", purpose: "reports", systemPrompt: "You report." });

describe("architect", () => {
  it("shows the model exactly the architect tools", async () => {
    const { chat } = setup();
    const { model, out } = chat([{ text: "hi" }]);
    expect((await out).status).toBe("ok");
    expect([...model.seenTools[0]!].sort()).toEqual([
      "add_mcp_tool", "connect_mcp_server", "create_automation", "create_bot", "create_mcp_server", "delete_automation",
      "grant", "list_capabilities", "list_mcp_server_tools", "pause_automation", "revoke", "run_bot", "set_subagents",
    ]);
    expect(APPROVAL_GATED).toEqual(["grant", "set_subagents", "create_mcp_server", "add_mcp_tool", "connect_mcp_server", "create_automation"]);
  });

  it("create_bot makes a bot with zero grants, a slug id and a 0700 workspace", async () => {
    const { chat, store, cfg } = setup();
    expect((await chat([newBot, { text: "ok" }]).out).status).toBe("ok");
    const b = await store.bots.get("daily-reporter-abcd");
    expect(b).toMatchObject({ name: "Daily Reporter", purpose: "reports", systemPrompt: "You report." });
    expect(await store.grants.list(b!.id)).toEqual([]);
    expect(statSync(join(cfg.dataDir, "bots", b!.id, "workspace")).mode & 0o777).toBe(0o700);
  });

  it("grant waits for approval, then applies; audit has request and decision (acceptance 6)", async () => {
    const { chat, runner, store } = setup();
    const first = await chat([newBot, call("grant", { botId: "daily-reporter-abcd", capabilities: ["shell"] })]).out;
    expect(first.status).toBe("waiting_approval");
    expect(await store.grants.list("daily-reporter-abcd")).toEqual([]);

    const out = await runner(scriptedModel([{ text: "granted" }])).resume(first.approvalId!, "approve", "op");
    expect(out).toMatchObject({ status: "ok", reply: "granted" });
    expect(await store.grants.list("daily-reporter-abcd")).toEqual(["shell"]);

    const rows = await store.audit.list({ botId: "architect", limit: 500 });
    const decisions = rows.filter((e) => e.kind === "approval").map((e) => e.decision).reverse();
    expect(decisions).toEqual(["requested", "approve"]);
    const calls = rows.filter((e) => e.kind === "tool_call");
    expect(calls.map((e) => e.tool).sort()).toEqual(["create_bot", "grant"]);
    expect(calls.every((e) => e.actor === "architect")).toBe(true);
    const grantRow = (await store.audit.list({ botId: "daily-reporter-abcd" })).find((e) => e.kind === "grant");
    expect(grantRow).toMatchObject({ actor: "architect", args: { capabilities: ["shell"] } });
  });

  it("every APPROVAL_GATED tool waits for approval and writes nothing before it", async () => {
    const { chat, store } = setup();
    await store.bots.create({ id: "b1", name: "b1", purpose: "p", systemPrompt: "s", model: "" });
    await store.grants.add("b1", ["fs.read", "subagents"], "t");
    await store.mcpServers.create({ id: "h", name: "h", kind: "hosted", scope: "global" });
    const args: Record<(typeof APPROVAL_GATED)[number], object> = {
      grant: { botId: "b1", capabilities: ["shell"] },
      set_subagents: { botId: "b1", subagents: [{ name: "r", description: "d", systemPrompt: "p", capabilities: ["fs.read"] }] },
      create_mcp_server: { name: "new-server", scope: "global" },
      add_mcp_tool: { serverId: "h", name: "t", kind: "script", spec: { code: "1", timeoutSec: 5 } },
      connect_mcp_server: { name: "ext", url: "https://x.test/mcp", scope: "global" },
      create_automation: { botId: "b1", message: "go", schedule: { kind: "every", everyMs: 60_000 } },
    };
    const snapshot = async () => JSON.stringify({
      grants: await store.grants.list("b1"), subs: (await store.bots.get("b1"))!.subagents, servers: (await store.mcpServers.list()).map((x) => x.id),
      tools: await store.mcpTools.list("h"), autos: await store.automations.list(),
    });
    const before = await snapshot();
    for (const name of APPROVAL_GATED) {
      const out = await chat([call(name, args[name])]).out;
      expect(out.status, name).toBe("waiting_approval");
      expect((await store.approvals.get(out.approvalId!))?.tool, name).toBe(name);
      expect(await snapshot(), name).toBe(before);
      // Clear the pending approval so the next run on the main thread is not refused.
      await store.approvals.decide(out.approvalId!, "rejected", "test");
      await store.runs.setStatus(out.runId, "error");
    }
  });

  it("a rejected grant writes no row", async () => {
    const { chat, runner, store } = setup();
    const first = await chat([newBot, call("grant", { botId: "daily-reporter-abcd", capabilities: ["shell"] })]).out;
    await runner(scriptedModel([{ text: "ok" }])).resume(first.approvalId!, "reject", "op");
    expect(await store.grants.list("daily-reporter-abcd")).toEqual([]);
  });

  it("grant of an invalid capability is a tool error and writes no row", async () => {
    const { chat, store, result } = setup({ approval: false });
    const out = await chat([newBot, call("grant", { botId: "daily-reporter-abcd", capabilities: ["fs.read", "fs.exec"] }), { text: "sorry" }]).out;
    expect(out).toMatchObject({ status: "ok", reply: "sorry" });
    expect(await result("grant")).toMatchObject({ decision: "error", reason: expect.stringMatching(/fs\.exec/) });
    expect(await store.grants.list("daily-reporter-abcd")).toEqual([]);
  });

  it("grant to an unknown bot is a tool error", async () => {
    const { chat, result } = setup({ approval: false });
    const out = await chat([call("grant", { botId: "ghost", capabilities: ["shell"] }), { text: "no" }]).out;
    expect(out.status).toBe("ok");
    expect(await result("grant")).toMatchObject({ decision: "error", reason: expect.stringMatching(/not found/) });
  });

  it("without approval, grant applies at once; revoke is never gated", async () => {
    const { chat, store } = setup({ approval: false });
    await chat([newBot, call("grant", { botId: "daily-reporter-abcd", capabilities: ["shell", "fs.read"] }), { text: "ok" }]).out;
    expect(await store.grants.list("daily-reporter-abcd")).toEqual(["fs.read", "shell"]);

    const gated = setup({ approval: true });
    await gated.store.grants.add((await gated.store.bots.create({ id: "b1", name: "b1", purpose: "p", systemPrompt: "s", model: "" })).id, ["shell"], "t");
    const out = await gated.chat([call("revoke", { botId: "b1", capabilities: ["shell"] }), { text: "revoked" }]).out;
    expect(out.status).toBe("ok");
    expect(await gated.store.grants.list("b1")).toEqual([]);
  });

  it("grant refuses a bot-scoped server of another bot and a wildcard on an external server", async () => {
    const { chat, store, result } = setup({ approval: false });
    await store.bots.create({ id: "b1", name: "b1", purpose: "p", systemPrompt: "s", model: "" });
    await store.mcpServers.create({ id: "priv", name: "priv", kind: "hosted", scope: "other-bot" });
    await store.mcpServers.create({ id: "ext", name: "ext", kind: "external", scope: "global", url: "https://x.test/mcp" });
    await chat([call("grant", { botId: "b1", capabilities: ["mcp:priv/*"] }), { text: "a" }]).out;
    expect((await result("grant"))?.decision).toBe("error");
    await chat([call("grant", { botId: "b1", capabilities: ["mcp:ext/*"] }), { text: "b" }]).out;
    expect(await result("grant")).toMatchObject({ decision: "error", reason: expect.stringMatching(/by name/) });
    await chat([call("grant", { botId: "b1", capabilities: ["mcp:ext/search"] }), { text: "c" }]).out;
    expect(await store.grants.list("b1")).toEqual(["mcp:ext/search"]);
  });

  it("grant rejects an approval gate that names no tool the bot could see (gates use the tool name)", async () => {
    const { chat, store, result } = setup({ approval: false });
    await store.bots.create({ id: "b1", name: "b1", purpose: "p", systemPrompt: "s", model: "" });
    await store.mcpServers.create({ id: "srv", name: "srv", kind: "hosted", scope: "global" });
    await store.mcpTools.upsert({ serverId: "srv", name: "search", kind: "http", spec: {} });
    await store.mcpServers.create({ id: "ext", name: "ext", kind: "external", scope: "global", url: "https://x.test/mcp" });
    // Bare MCP tool name: the bot sees `srv_search`, so this gate would gate nothing.
    await chat([call("grant", { botId: "b1", capabilities: ["mcp:srv/search", "approval:search"] }), { text: "a" }]).out;
    expect(await result("grant")).toMatchObject({ decision: "error", reason: expect.stringMatching(/srv_search|not a tool/) });
    expect(await store.grants.list("b1")).toEqual([]);
    for (const bad of ["approval:nope", "approval:srv_missing", "approval:ext_fetch", "approval:ghost_search"]) {
      await chat([call("grant", { botId: "b1", capabilities: [bad] }), { text: "x" }]).out;
      expect((await result("grant"))?.decision, bad).toBe("error");
    }
    expect(await store.grants.list("b1")).toEqual([]);
    // Accepted forms: builtin, host git tool, hosted stored tool, external tool granted in the same call or already.
    await chat([call("grant", { botId: "b1", capabilities: ["approval:execute", "approval:git_clone", "approval:srv_search"] }), { text: "ok" }]).out;
    await chat([call("grant", { botId: "b1", capabilities: ["mcp:ext/fetch", "approval:ext_fetch"] }), { text: "ok" }]).out;
    await chat([call("grant", { botId: "b1", capabilities: ["mcp:ext/post"] }), { text: "ok" }]).out;
    await chat([call("grant", { botId: "b1", capabilities: ["approval:ext_post"] }), { text: "ok" }]).out;
    expect((await store.grants.list("b1")).sort()).toEqual(
      ["approval:execute", "approval:ext_fetch", "approval:ext_post", "approval:git_clone", "approval:srv_search", "mcp:ext/fetch", "mcp:ext/post"],
    );
  });

  it("create_mcp_server waits for approval and writes nothing before it", async () => {
    const { chat, runner, store } = setup();
    await store.bots.create({ id: "b1", name: "b1", purpose: "p", systemPrompt: "s", model: "" });
    const first = await chat([call("create_mcp_server", { name: "Weather API", scope: "bot:b1" })]).out;
    expect(first.status).toBe("waiting_approval");
    expect(await store.mcpServers.list()).toEqual([]);
    await runner(scriptedModel([{ text: "made" }])).resume(first.approvalId!, "approve", "op");
    const s = await store.mcpServers.get("weather-api");
    expect(s).toMatchObject({ kind: "hosted", scope: "b1" });
    expect(serverVisible(s!.scope, "b1")).toBe(true);
    expect(serverVisible(s!.scope, "b2")).toBe(false);
  });

  it("create_mcp_server refuses an unknown bot scope", async () => {
    const { chat, store, result } = setup({ approval: false });
    await chat([call("create_mcp_server", { name: "x", scope: "bot:ghost" }), { text: "no" }]).out;
    expect((await result("create_mcp_server"))?.decision).toBe("error");
    expect(await store.mcpServers.list()).toEqual([]);
  });

  it("add_mcp_tool validates the spec per kind and only targets hosted servers", async () => {
    const { chat, store, result } = setup({ approval: false });
    await store.mcpServers.create({ id: "h", name: "h", kind: "hosted", scope: "global" });
    await store.mcpServers.create({ id: "ext", name: "ext", kind: "external", scope: "global", url: "https://x.test/mcp" });
    const http = { method: "GET", urlTemplate: "https://api.test/q?city={city}", allowedHosts: ["api.test"], headers: { Authorization: "secret:API_KEY" } };
    const bad: Array<[object, string]> = [
      [{ serverId: "ext", name: "t", kind: "http", spec: http }, "hosted"],
      [{ serverId: "h", name: "t", kind: "http", spec: { ...http, allowedHosts: [] } }, "allowedHosts"],
      [{ serverId: "h", name: "t", kind: "http", spec: { ...http, allowedHosts: ["API.test"] } }, "allowedHosts"],
      [{ serverId: "h", name: "t", kind: "http", spec: { ...http, headers: { X: "secret:lower" } } }, "secret"],
      [{ serverId: "h", name: "t", kind: "http", spec: { ...http, headers: { Authorization: "Bearer ghp_literal" } } }, "secret"],
      [{ serverId: "h", name: "t", kind: "http", spec: { ...http, headers: { "X-Api-Key": "abc123" } } }, "secret"],
      [{ serverId: "h", name: "t", kind: "http", spec: { ...http, headers: { Authorization: "Digest secret:GH" } } }, "secret"],
      [{ serverId: "h", name: "t", kind: "script", spec: { code: "x", timeoutSec: 0 } }, "timeoutSec"],
      [{ serverId: "h", name: "t", kind: "script", spec: { code: "x", timeoutSec: 121 } }, "timeoutSec"],
    ];
    for (const [args, why] of bad) {
      await chat([call("add_mcp_tool", args), { text: "x" }]).out;
      expect(await result("add_mcp_tool"), why).toMatchObject({ decision: "error", reason: expect.stringMatching(new RegExp(why)) });
    }
    expect(await store.mcpTools.list("h")).toEqual([]);
    await chat([call("add_mcp_tool", { serverId: "h", name: "weather", kind: "http", spec: http }), { text: "x" }]).out;
    await chat([call("add_mcp_tool", { serverId: "h", name: "json", kind: "http", spec: { ...http, headers: { "content-type": "application/json", Authorization: "secret:GH" } } }), { text: "x" }]).out;
    await chat([call("add_mcp_tool", { serverId: "h", name: "sum", kind: "script", spec: { code: "1", timeoutSec: 5 } }), { text: "x" }]).out;
    await chat([call("add_mcp_tool", { serverId: "h", name: "bearer", kind: "http", spec: { ...http, headers: { Authorization: "Bearer secret:GH" } } }), { text: "x" }]).out;
    expect((await store.mcpTools.list("h")).map((t) => t.name)).toEqual(["bearer", "json", "sum", "weather"]);
  });

  it("connect_mcp_server needs https (127.0.0.1 http only when allowed) and a secret ref", async () => {
    const strict = setup({ approval: false });
    await strict.chat([call("connect_mcp_server", { name: "ext", url: "http://127.0.0.1:9/mcp", scope: "global" }), { text: "x" }]).out;
    expect((await strict.result("connect_mcp_server"))?.decision).toBe("error");
    await strict.chat([call("connect_mcp_server", { name: "ext", url: "https://x.test/mcp", authSecretRef: "MY_TOKEN", scope: "global" }), { text: "x" }]).out;
    expect((await strict.result("connect_mcp_server"))?.decision).toBe("error");
    expect(await strict.store.mcpServers.list()).toEqual([]);
    await strict.chat([call("connect_mcp_server", { name: "ext", url: "https://x.test/mcp", authSecretRef: "secret:MY_TOKEN", scope: "global" }), { text: "x" }]).out;
    expect(await strict.store.mcpServers.get("ext")).toMatchObject({ kind: "external", url: "https://x.test/mcp", authSecretRef: "secret:MY_TOKEN" });

    const local = setup({ approval: false, allowLocalHttpMcp: true });
    await local.chat([call("connect_mcp_server", { name: "loc", url: "http://127.0.0.1:9/mcp", scope: "global" }), { text: "x" }]).out;
    expect((await local.store.mcpServers.get("loc"))?.kind).toBe("external");
  });

  it("connect_mcp_server with auth oauth registers a login_required server", async () => {
    const { chat, store, result } = setup({ approval: false });
    const url = "https://x.test/mcp";
    await chat([call("connect_mcp_server", { name: "ext", url, auth: "oauth", scopes: ["read", "write"], scope: "global" }), { text: "x" }]).out;
    expect(await store.mcpServers.get("ext")).toMatchObject({ kind: "external", auth: "oauth", authSecretRef: null });
    expect(await store.mcpOAuth.get("ext")).toMatchObject({ status: "login_required", scopes: ["read", "write"] });
    expect(JSON.parse(String((await result("connect_mcp_server"))?.reason ?? "{}"))).toEqual({
      serverId: "ext", kind: "external", auth: "oauth", status: "login_required", scope: "global",
    });
  });

  it("connect_mcp_server rejects bad auth combinations and writes nothing", async () => {
    const off = setup({ approval: false, oauthEnabled: false });
    const on = setup({ approval: false });
    const base = { name: "ext", url: "https://x.test/mcp", scope: "global" };
    const cases: [typeof on, object, RegExp][] = [
      [on, { ...base, auth: "oauth", authSecretRef: "secret:T" }, /auth oauth does not take authSecretRef/],
      [off, { ...base, auth: "oauth" }, /OAuth is off: set DEEPBOTS_OAUTH_KEY/],
      [on, { ...base, auth: "oauth", scopes: [""] }, /scope/],
      [on, { ...base, auth: "oauth", scopes: ["a b"] }, /scope/],
      [on, { ...base, scopes: ["read"] }, /scopes need auth oauth/],
      [on, { ...base, auth: "secret" }, /auth secret needs authSecretRef/],
      [on, { ...base, auth: "none", authSecretRef: "secret:T" }, /authSecretRef/],
    ];
    for (const [env, args, why] of cases) {
      await env.chat([call("connect_mcp_server", args), { text: "x" }]).out;
      expect(await env.result("connect_mcp_server"), why.source).toMatchObject({ decision: "error", reason: expect.stringMatching(why) });
      expect(await env.store.mcpServers.list(), why.source).toEqual([]);
    }
  });

  it("connect_mcp_server with auth oauth still waits for approval", async () => {
    const { chat, store } = setup();
    const out = await chat([call("connect_mcp_server", { name: "ext", url: "https://x.test/mcp", auth: "oauth", scope: "global" })]).out;
    expect(out.status).toBe("waiting_approval");
    expect(await store.mcpServers.list()).toEqual([]);
  });

  it("create_automation validates the schedule and narrows only inside the grant", async () => {
    const { chat, store, result } = setup({ approval: false });
    await store.bots.create({ id: "b1", name: "b1", purpose: "p", systemPrompt: "s", model: "" });
    await store.grants.add("b1", ["fs.read", "shell"], "t");
    const base = { botId: "b1", message: "go" };
    await chat([call("create_automation", { ...base, schedule: { kind: "every", everyMs: 30_000 } }), { text: "x" }]).out;
    expect((await result("create_automation"))?.decision).toBe("error");
    await chat([call("create_automation", { ...base, schedule: { kind: "event", source: "gh", secretRef: "secret:HOOK_KEY" } }), { text: "x" }]).out;
    expect(await result("create_automation")).toMatchObject({ decision: "error", reason: expect.stringMatching(/source/) });
    const hook = { kind: "event", source: "webhook", secretRef: "secret:HOOK_KEY" };
    // The payload is untrusted: no event automation without narrowing, and never on the main thread.
    await chat([call("create_automation", { ...base, schedule: hook }), { text: "x" }]).out;
    expect(await result("create_automation")).toMatchObject({ decision: "error", reason: expect.stringMatching(/toolsAllow/) });
    await chat([call("create_automation", { ...base, schedule: hook, toolsAllow: ["fs.read"], session: "main" }), { text: "x" }]).out;
    expect(await result("create_automation")).toMatchObject({ decision: "error", reason: expect.stringMatching(/isolated/) });
    expect(await store.automations.list()).toEqual([]);
    await chat([call("create_automation", { ...base, schedule: hook, toolsAllow: ["fs.read"] }), { text: "x" }]).out;
    const ev = await store.automations.list();
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ schedule: { kind: "event", source: "webhook", secretRef: "secret:HOOK_KEY" }, nextRunAt: null });
    await store.automations.delete(ev[0]!.id);
    await chat([call("create_automation", { ...base, schedule: { kind: "every", everyMs: 60_000 }, toolsAllow: ["fs.write"] }), { text: "x" }]).out;
    expect((await result("create_automation"))?.decision).toBe("error");
    await chat([call("create_automation", { botId: "architect", message: "x", schedule: { kind: "every", everyMs: 60_000 } }), { text: "x" }]).out;
    expect((await result("create_automation"))?.decision).toBe("error");
    expect(await store.automations.list()).toEqual([]);
    for (const url of ["https://127.0.0.1/hook", "https://169.254.169.254/latest", "http://example.com/hook", "https://u:p@example.com/x"]) {
      await chat([call("create_automation", { ...base, schedule: { kind: "every", everyMs: 60_000 }, delivery: { mode: "webhook", url } }), { text: "x" }]).out;
      expect((await result("create_automation"))?.decision).toBe("error");
    }
    expect(await store.automations.list()).toEqual([]);

    const before = Date.now();
    await chat([call("create_automation", { ...base, schedule: { kind: "every", everyMs: 60_000 }, toolsAllow: ["fs.read"] }), { text: "x" }]).out;
    const [a] = await store.automations.list();
    expect(a).toMatchObject({ botId: "b1", enabled: true, toolsAllow: ["fs.read"], message: "go" });
    expect(a!.nextRunAt).toBeGreaterThanOrEqual(before + 60_000);

    await chat([call("pause_automation", { id: a!.id }), { text: "x" }]).out;
    expect((await store.automations.get(a!.id))?.enabled).toBe(false);
    await chat([call("delete_automation", { id: a!.id }), { text: "x" }]).out;
    expect(await store.automations.list()).toEqual([]);
  });

  it("set_subagents accepts only capabilities inside the bot grant", async () => {
    const { chat, store, result } = setup({ approval: false });
    await store.bots.create({ id: "b1", name: "b1", purpose: "p", systemPrompt: "s", model: "" });
    await store.grants.add("b1", ["fs.read", "subagents"], "t");
    const sub = (capabilities: string[]) => ({ name: "reader", description: "d", systemPrompt: "p", capabilities });
    await chat([call("set_subagents", { botId: "b1", subagents: [sub(["shell"])] }), { text: "x" }]).out;
    expect((await result("set_subagents"))?.decision).toBe("error");
    expect((await store.bots.get("b1"))!.subagents).toEqual([]);
    await chat([call("set_subagents", { botId: "b1", subagents: [sub(["fs.read"])] }), { text: "x" }]).out;
    expect((await store.bots.get("b1"))!.subagents).toEqual([sub(["fs.read"])]);
  });

  it("run_bot runs the target bot as initiator architect and refuses the architect itself", async () => {
    const { chat, store, result } = setup();
    await store.bots.create({ id: "b1", name: "b1", purpose: "p", systemPrompt: "s", model: "" });
    // One scripted model serves both agents, in call order.
    const out = await chat([call("run_bot", { botId: "b1", message: "hello" }), { text: "bot says hi" }, { text: "done" }]).out;
    expect(out).toMatchObject({ status: "ok", reply: "done" });
    expect(await result("run_bot")).toMatchObject({ decision: "ok", reason: expect.stringMatching(/bot says hi/) });
    const start = (await store.audit.list({ botId: "b1" })).find((e) => e.kind === "run_start");
    expect(start).toMatchObject({ initiator: "architect", actor: "architect" });

    await chat([call("run_bot", { botId: "architect", message: "loop" }), { text: "no" }]).out;
    expect((await result("run_bot"))?.decision).toBe("error");
  });

  it("run_bot masks in-scope secrets of the target bot in the reply and the architect audit", async () => {
    const { chat, store, env, result } = setup();
    env.GH_TOKEN = "ghp_supersecret123";
    await store.bots.create({ id: "b1", name: "b1", purpose: "p", systemPrompt: "s", model: "" });
    await store.grants.add("b1", ["host.git:github.com/x/*"], "t");
    await store.secretScopes.add("GH_TOKEN", "host.git:github.com/x/*");
    await chat([call("run_bot", { botId: "b1", message: "leak" }), { text: "token is ghp_supersecret123" }, { text: "done" }]).out;
    const row = (await result("run_bot"))!;
    expect(row.reason).toMatch(/token is \*\*\*/);
    expect(JSON.stringify(await store.audit.list({ limit: 500 }))).not.toMatch(/ghp_supersecret123/);
  });

  it("with approval on, revoke refuses to drop an approval gate", async () => {
    const { chat, store, result } = setup();
    await store.bots.create({ id: "b1", name: "b1", purpose: "p", systemPrompt: "s", model: "" });
    await store.grants.add("b1", ["shell", "approval:execute"], "t");
    const out = await chat([call("revoke", { botId: "b1", capabilities: ["approval:execute"] }), { text: "no" }]).out;
    expect(out.status).toBe("ok");
    expect(await result("revoke")).toMatchObject({ decision: "error", reason: expect.stringMatching(/approval/) });
    expect(await store.grants.list("b1")).toEqual(["approval:execute", "shell"]);
  });

  it("list_capabilities returns grammar, deny list and catalog without secrets", async () => {
    const { chat, store, env, result } = setup();
    env.API_KEY = "sk-very-secret";
    await store.mcpServers.create({ id: "h", name: "h", kind: "hosted", scope: "global" });
    await store.mcpTools.upsert({ serverId: "h", name: "weather", kind: "http", spec: { headers: { "X-Literal": "literal-token-123" } } });
    await store.mcpServers.create({ id: "ext", name: "ext", kind: "external", scope: "global", url: "https://x.test/mcp", authSecretRef: "secret:API_KEY" });
    await store.globalPolicy.add("shell");
    await chat([call("list_capabilities", {}), { text: "x" }]).out;
    const text = (await result("list_capabilities"))!.reason!;
    expect(text).toMatch(/mcp:<serverId>\/<tool>/);
    expect(text).toMatch(/weather/);
    expect(text).toMatch(/"shell"/);
    expect(text).not.toMatch(/literal-token-123|sk-very-secret/);
  });

  it("list_capabilities shows an OAuth server as authenticated only while its login is connected", async () => {
    const { chat, store, result } = setup({ approval: false });
    await chat([call("connect_mcp_server", { name: "ext", url: "https://x.test/mcp", auth: "oauth", scope: "global" }), { text: "x" }]).out;
    const ext = async () => {
      await chat([call("list_capabilities", {}), { text: "x" }]).out;
      return JSON.parse((await result("list_capabilities"))!.reason!).servers.find((s: { id: string }) => s.id === "ext");
    };
    expect(await ext()).toMatchObject({ auth: "oauth", status: "login_required", hasAuth: false });
    const audit = { kind: "mcp_oauth", tool: "ext", actor: "operator", botId: null, runId: null, initiator: "manual" } as const;
    await store.atomic.finishOAuthLogin("ext", "sealed", null, { ...audit, decision: "connected" });
    expect(await ext()).toMatchObject({ auth: "oauth", status: "connected", hasAuth: true });
    await store.atomic.markOAuth("ext", "expired", "login expired", { ...audit, decision: "expired" });
    expect(await ext()).toMatchObject({ auth: "oauth", status: "expired", hasAuth: false });
  });

  it("list_capabilities shows a secret server as authenticated only after the operator allows its secret", async () => {
    const { chat, store, result } = setup();
    await store.mcpServers.create({ id: "gh", name: "gh", kind: "external", scope: "global", url: "https://x.test/mcp", authSecretRef: "secret:GITHUB_TOKEN" });
    const gh = async () => {
      await chat([call("list_capabilities", {}), { text: "x" }]).out;
      return JSON.parse((await result("list_capabilities"))!.reason!).servers.find((s: { id: string }) => s.id === "gh");
    };
    expect(await gh()).toMatchObject({ hasAuth: false, secretAllowed: false, operatorRuns: "deepbots secret-scope GITHUB_TOKEN mcp:gh" });
    await store.secretScopes.add("GITHUB_TOKEN", "mcp:gh");
    expect(await gh()).toMatchObject({ hasAuth: true });
    expect(await gh()).not.toHaveProperty("operatorRuns");
  });

  it("list_mcp_server_tools lists an external server's tools over its secret, and grants nothing", async () => {
    const { chat, store, env, result } = setup({ approval: false, allowLocalHttpMcp: true });
    const app = new Hono();
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "plain", version: "0.1.0" });
      server.registerTool("list_prs", { description: "Lists open pull requests" }, async () => ({ content: [{ type: "text", text: "[]" }] }));
      server.registerTool("get_pr", { description: "Reads one pull request" }, async () => ({ content: [{ type: "text", text: "{}" }] }));
      return server;
    }, { responseMode: "json" });
    app.all("/mcp", async (c) => (c.req.header("authorization") === "Bearer static-secret-value"
      ? handler.fetch(c.req.raw)
      : new Response("nope", { status: 403 })));
    const plain: ServerType = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((res) => plain.once("listening", () => res()));
    try {
      const url = `http://127.0.0.1:${(plain.address() as AddressInfo).port}/mcp`;
      await store.mcpServers.create({ id: "gh", name: "gh", kind: "external", scope: "global", url, authSecretRef: "secret:EXT_TOKEN" });
      env.EXT_TOKEN = "static-secret-value";

      // The secret is not allowed for the server yet: the listing fails with the skip reason.
      await chat([call("list_mcp_server_tools", { serverId: "gh" }), { text: "x" }]).out;
      expect(await result("list_mcp_server_tools")).toMatchObject({ decision: "error", reason: expect.stringMatching(/secret EXT_TOKEN is not allowed for mcp:gh/) });

      await store.secretScopes.add("EXT_TOKEN", "mcp:gh");
      await chat([call("list_mcp_server_tools", { serverId: "gh" }), { text: "x" }]).out;
      const row = (await result("list_mcp_server_tools"))!;
      expect(row.decision).toBe("ok");
      expect(JSON.parse(row.reason!)).toEqual({
        serverId: "gh", kind: "external", total: 2, tools: [
          { name: "get_pr", description: "Reads one pull request", capability: "mcp:gh/get_pr" },
          { name: "list_prs", description: "Lists open pull requests", capability: "mcp:gh/list_prs" },
        ],
      });
      expect(row.reason).not.toMatch(/static-secret-value/);

      await chat([call("list_mcp_server_tools", { serverId: "gh", query: "LIST nothing" }), { text: "x" }]).out;
      expect(JSON.parse((await result("list_mcp_server_tools"))!.reason!).tools.map((t: { name: string }) => t.name)).toEqual(["list_prs"]);
      expect(await store.grants.list("architect")).toEqual([]);
    } finally {
      plain.close();
    }
  });

  it("respects the step budget (recursionLimit)", async () => {
    const { chat } = setup({ maxSteps: 2 });
    const out = await chat(Array.from({ length: 20 }, () => call("list_capabilities", {}))).out;
    expect(out.status).toBe("error");
    expect(out.reply).toMatch(/recursion/i);
  });
});
