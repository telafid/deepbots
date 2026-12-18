import type { Server } from "node:http";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { listen } from "../../src/main.ts";
import { composeForTest, ModelRouter, runAudit } from "../helpers/e2e.ts";

/**
 * Acceptance 4 (MCP) and 7a (telemetry), through the real composition (`compose` from main.ts),
 * the real runner, policy, hosted MCP server and MCP client, with a scripted model. No Docker:
 * the bots here hold only MCP and `todo` capabilities, which need no sandbox.
 */

const schemaAny = { type: "object", properties: {}, additionalProperties: true };
const httpTool = (path: string) => ({
  method: "GET", urlTemplate: `https://api.example.com/${path}`, inputSchema: schemaAny, allowedHosts: ["api.example.com"],
});

const exporter = new InMemorySpanExporter();
const models = new ModelRouter();
const fetchSpy = vi.fn(async (url: string | URL | Request) => new Response(`echo from ${String(url)}`, { status: 200 }));
/** Names of every `tools/call` that reached the hosted MCP server. */
const serverCalls: string[] = [];

let c: Awaited<ReturnType<typeof composeForTest>>;
let mcpServer: Server;

beforeAll(async () => {
  c = await composeForTest({
    overrides: { model: models.factory, exporter, mcpFetch: fetchSpy as unknown as typeof fetch },
  });
  // Count MCP calls at the server boundary, in front of the real hosted MCP app.
  const outer = new Hono();
  outer.use("/mcp/*", async (ctx, next) => {
    if (ctx.req.method === "POST") {
      try {
        const body: any = await ctx.req.raw.clone().json();
        for (const m of [body].flat()) if (m?.method === "tools/call") serverCalls.push(String(m.params?.name));
      } catch { /* not JSON-RPC */ }
    }
    await next();
  });
  outer.route("/", c.mcp);
  mcpServer = await listen(outer, c.mcpPort, "127.0.0.1");
});

afterAll(async () => {
  await new Promise<void>((r) => mcpServer?.close(() => r()));
  await c?.telemetry.shutdown();
  await c?.store.close();
});

describe("acceptance 4: hosted MCP tool added at runtime", () => {
  it("appears for the bot with the grant, never for the bot without, and an ungranted call never reaches the server", async () => {
    await c.store.mcpServers.create({ id: "demo", name: "demo", kind: "hosted", scope: "global" });
    await c.store.mcpTools.upsert({ serverId: "demo", name: "other", kind: "http", spec: httpTool("other") });
    const withGrant = await c.store.bots.create({ name: "with-grant", purpose: "p", systemPrompt: "s", model: "with-grant" });
    const without = await c.store.bots.create({ name: "without", purpose: "p", systemPrompt: "s", model: "without" });
    await c.store.grants.add(withGrant.id, ["mcp:demo/*"], "test");
    await c.store.grants.add(without.id, ["mcp:demo/other"], "test");

    // Before the tool exists.
    const before = models.next("with-grant", [{ text: "hi" }]);
    expect((await c.runner.run(withGrant.id, { message: "x", session: "isolated", initiator: "manual" })).status).toBe("ok");
    expect(before.seenTools[0]).toEqual(["demo_other"]);

    // Added at runtime: no restart, no new grant.
    await c.store.mcpTools.upsert({ serverId: "demo", name: "echo", kind: "http", spec: httpTool("echo") });

    const granted = models.next("with-grant", [{ toolCalls: [{ name: "demo_echo", args: {} }] }, { text: "done" }]);
    const g = await c.runner.run(withGrant.id, { message: "x", session: "isolated", initiator: "manual" });
    expect(g.status).toBe("ok");
    expect([...granted.seenTools[0]!].sort()).toEqual(["demo_echo", "demo_other"]);
    expect(serverCalls).toEqual(["echo"]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const gRows = await runAudit(c, g.runId);
    expect(gRows.find((r) => r.kind === "tool_result" && r.tool === "demo_echo")?.reason).toContain("echo from https://api.example.com/echo");

    const denied = models.next("without", [{ toolCalls: [{ name: "demo_echo", args: {} }] }, { text: "done" }]);
    const d = await c.runner.run(without.id, { message: "x", session: "isolated", initiator: "manual" });
    expect(d.status).toBe("ok");
    expect(d.reply).toBe("done");
    expect(denied.seenTools[0]).toEqual(["demo_other"]);
    const dRows = await runAudit(c, d.runId);
    expect(dRows.filter((r) => r.kind === "tool_denied").map((r) => r.tool)).toEqual(["demo_echo"]);
    expect(dRows.some((r) => r.kind === "tool_call")).toBe(false);
    // The denial happened in the policy layer: no new MCP call and no outbound fetch.
    expect(serverCalls).toEqual(["echo"]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("acceptance 7a: spans of one scripted run", () => {
  it("has invoke_agent, chat and execute_tool spans, each with bot.id", async () => {
    const bot = await c.store.bots.create({ name: "otel-bot", purpose: "p", systemPrompt: "s", model: "otel" });
    await c.store.grants.add(bot.id, ["todo"], "test");
    models.next("otel", [
      { toolCalls: [{ name: "write_todos", args: { todos: [{ content: "check spans", status: "pending" }] } }] },
      { text: "done" },
    ]);
    const out = await c.runner.run(bot.id, { message: "x", initiator: "manual" });
    expect(out.status).toBe("ok");
    await c.telemetry.forceFlush();

    const spans = exporter.getFinishedSpans().filter((s) => s.attributes["deepbots.run_id"] === out.runId);
    const names = spans.map((s) => s.name);
    expect(names.filter((n) => n.startsWith("invoke_agent "))).toHaveLength(1);
    expect(names.filter((n) => n.startsWith("chat ")).length).toBeGreaterThanOrEqual(2);
    expect(names).toContain("execute_tool write_todos");
    for (const s of spans) expect(s.attributes["bot.id"], s.name).toBe(bot.id);
    for (const s of spans) expect(s.resource.attributes["service.name"]).toBe("deepbots");
  });
});
