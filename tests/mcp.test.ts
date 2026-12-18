import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Store } from "../src/store/port.ts";
import { memStore, testSecretCache } from "./helpers/store.ts";
import { mountHostedMcp, type HostedMcpDeps } from "../src/mcp/hosted.ts";
import { buildBotMcpTools, mcpCallGate } from "../src/mcp/client.ts";
import { DockerSandboxProvider } from "../src/sandbox/provider.ts";
import { resolveDockerSocket } from "../src/config/env.ts";
import { dockerAvailable } from "./helpers/docker.ts";

const schemaAny = { type: "object", properties: {}, additionalProperties: true };
const httpSpec = (url: string, extra: Record<string, unknown> = {}) => ({
  method: "GET", urlTemplate: url, inputSchema: schemaAny, allowedHosts: ["api.example.com"], ...extra,
});

let dir: string;
let store: Store;
let server: ServerType;
let baseUrl: string;
let fetchSpy: ReturnType<typeof vi.fn>;
let runEphemeral: ReturnType<typeof vi.fn>;
let botA: string;
let botB: string;

async function start(extra: Partial<HostedMcpDeps> = {}) {
  const app = new Hono();
  mountHostedMcp(app, { secretCache: testSecretCache(),
    store, env: { GITHUB_TOKEN: "ghp_supersecret" }, fetch: fetchSpy as unknown as typeof fetch,
    sandbox: { runEphemeral } as unknown as HostedMcpDeps["sandbox"], sandboxImage: "deepbots-sandbox:dev", ...extra,
  });
  server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((r) => server.once("listening", () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function newBot(name: string) {
  return (await store.bots.create({ name, purpose: "t", systemPrompt: "t", model: "m" })).id;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "mcp-"));
  ({ store } = memStore());
  fetchSpy = vi.fn(async () => new Response("remote-body", { status: 200 }));
  runEphemeral = vi.fn(async () => ({ stdout: "script-out", stderr: "", exitCode: 0 }));
  botA = await newBot("a");
  botB = await newBot("b");
  await store.mcpServers.create({ id: "s1", name: "s1", kind: "hosted", scope: "global" });
  await store.mcpTools.upsert({ serverId: "s1", name: "a", kind: "http", spec: httpSpec("https://api.example.com/a") });
  await store.mcpTools.upsert({ serverId: "s1", name: "b", kind: "script", spec: { code: "1", inputSchema: schemaAny, timeoutSec: 5 } });
  await start();
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

const grantBoth = (botId: string, caps: string[]) => store.grants.add(botId, caps, "test");
const build = (botId: string, caps: string[]) => buildBotMcpTools({ secretCache: testSecretCache(), oauthKey: null, publicUrl: "", store, botId, caps, mcpBaseUrl: baseUrl });

async function rawClient(token?: string, serverId = "s1") {
  const client = new Client({ name: "t", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/${serverId}`), {
    requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : {},
  });
  await client.connect(transport);
  return client;
}

describe("mcpServers id", () => {
  it("rejects ids that are unsafe as a tool-name prefix", async () => {
    await expect(store.mcpServers.create({ id: "Bad_Id", name: "x", kind: "hosted", scope: "global" })).rejects.toThrow();
    expect((await store.mcpServers.create({ name: "x", kind: "hosted", scope: "global" })).id).toMatch(/^[a-z0-9-]{1,40}$/);
  });
});

describe("buildBotMcpTools + hosted server", () => {
  it("bot A sees only granted tools, bot B with no caps sees none (acceptance 4)", async () => {
    await grantBoth(botA, ["mcp:s1/a"]);
    const a = await build(botA, ["mcp:s1/a"]);
    expect(a.tools.map((t) => t.name)).toEqual(["s1_a"]);
    expect(a.nameToCap.get("s1_a")).toBe("mcp:s1/a");
    await a.close();
    const b = await build(botB, []);
    expect(b.tools).toEqual([]);
    await b.close();
  });

  it("a tool added at runtime shows up on the next build without restart", async () => {
    await grantBoth(botA, ["mcp:s1/*"]);
    const first = await build(botA, ["mcp:s1/a", "mcp:s1/b"]);
    expect(first.tools.map((t) => t.name).sort()).toEqual(["s1_a", "s1_b"]);
    await first.close();
    await store.mcpTools.upsert({ serverId: "s1", name: "c", kind: "script", spec: { code: "2", inputSchema: schemaAny, timeoutSec: 5 } });
    const second = await build(botA, ["mcp:s1/*"]);
    expect(second.tools.map((t) => t.name).sort()).toEqual(["s1_a", "s1_b", "s1_c"]);
    await second.close();
  });

  it("server scoped to bot A is invisible to B even with mcp:<id>/*", async () => {
    await store.mcpServers.create({ id: "priv-a", name: "p", kind: "hosted", scope: botA });
    await store.mcpTools.upsert({ serverId: "priv-a", name: "x", kind: "script", spec: { code: "1", inputSchema: schemaAny, timeoutSec: 5 } });
    await grantBoth(botA, ["mcp:priv-a/*"]);
    await grantBoth(botB, ["mcp:priv-a/*"]);
    const a = await build(botA, ["mcp:priv-a/*"]);
    expect(a.tools.map((t) => t.name)).toEqual(["priv-a_x"]);
    await a.close();
    const b = await build(botB, ["mcp:priv-a/*"]);
    expect(b.tools).toEqual([]);
    await b.close();
    const res = await fetch(`${baseUrl}/mcp/priv-a`, {
      method: "POST", headers: { Authorization: `Bearer ${await store.mcpTokens.issue(botB)}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(404);
  });

  it("script tool runs in an ephemeral sandbox with the input on stdin", async () => {
    await grantBoth(botA, ["mcp:s1/b"]);
    const a = await build(botA, ["mcp:s1/b"]);
    const out = await a.tools[0]!.invoke({ n: 1 });
    expect(JSON.stringify(out)).toContain("script-out");
    expect(runEphemeral).toHaveBeenCalledWith({
      image: "deepbots-sandbox:dev", cmd: ["node", "-e", "1"], stdin: JSON.stringify({ n: 1 }), timeoutSec: 5,
    });
    await a.close();
  });

  it("revoking a grant takes effect on the next call (per-request recompute)", async () => {
    await grantBoth(botA, ["mcp:s1/b"]);
    const a = await build(botA, ["mcp:s1/b"]);
    await store.grants.remove(botA, ["mcp:s1/b"]);
    await expect(a.tools[0]!.invoke({})).rejects.toThrow();
    expect(runEphemeral).not.toHaveBeenCalled();
    await a.close();
  });

  it("global deny removes the tool server-side", async () => {
    await grantBoth(botA, ["mcp:s1/a", "mcp:s1/b"]);
    await store.globalPolicy.add("mcp:s1/b");
    const client = await rawClient(await store.mcpTokens.issue(botA));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["a"]);
    await client.close();
  });
});

describe("hosted auth and tool boundary", () => {
  it("no token -> 401; unknown token -> 401", async () => {
    const res = await fetch(`${baseUrl}/mcp/s1`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    const res2 = await fetch(`${baseUrl}/mcp/s1`, {
      method: "POST", headers: { Authorization: "Bearer nope", "content-type": "application/json" }, body: "{}",
    });
    expect(res2.status).toBe(401);
  });

  it("token of a deleted bot -> 401", async () => {
    const token = await store.mcpTokens.issue(botB);
    await store.bots.delete(botB);
    const res = await fetch(`${baseUrl}/mcp/s1`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}",
    });
    expect(res.status).toBe(401);
  });

  it("bot B calling tool a -> tool not found, nothing runs", async () => {
    const client = await rawClient(await store.mcpTokens.issue(botB));
    expect((await client.listTools()).tools).toEqual([]);
    let msg = "";
    try {
      const r = await client.callTool({ name: "a", arguments: {} });
      msg = JSON.stringify(r);
      expect(r.isError).toBe(true);
    } catch (e) {
      msg = String(e);
    }
    expect(msg.toLowerCase()).toMatch(/not found|unknown tool/);
    expect(fetchSpy).not.toHaveBeenCalled();
    await client.close();
  });

  it("client-side call gate refuses names outside caps", async () => {
    const gate = mcpCallGate(botA, new Set(["s1"]), new Map([["s1", new Set(["a"])]]));
    expect(() => gate({ serverName: "s1", name: "a" })).not.toThrow();
    expect(() => gate({ serverName: "s1", name: "b" })).toThrow(/not granted/);
    expect(() => gate({ serverName: "other", name: "a" })).toThrow(/not granted/);
    const wild = mcpCallGate(botA, new Set(["s1"]), new Map([["s1", new Set(["*"])]]));
    expect(() => wild({ serverName: "s1", name: "zzz" })).not.toThrow();
  });
});

describe("external servers", () => {
  // The hosted endpoint stands in for an external MCP server; its bearer is the secret.
  const external = async (scope = "global") => {
    await store.mcpServers.create({
      id: "ext", name: "ext", kind: "external", scope, url: `${baseUrl}/mcp/s1`, authSecretRef: "secret:EXT_TOKEN",
    });
    await grantBoth(botA, ["mcp:s1/a"]);
    return { EXT_TOKEN: await store.mcpTokens.issue(botA) };
  };

  it("auth secret without a scope row -> server skipped with a warning", async () => {
    const env = await external();
    const warn = vi.fn();
    const r = await buildBotMcpTools({ secretCache: testSecretCache(), oauthKey: null, publicUrl: "", store, botId: botA, caps: ["mcp:ext/a"], mcpBaseUrl: baseUrl, env, allowInsecureLoopback: true, warn });
    expect(r.tools).toEqual([]);
    expect(r.warnings.join()).toMatch(/EXT_TOKEN is not allowed/);
    expect(warn).toHaveBeenCalled();
    await r.close();
  });

  it("auth secret with scope row -> connected, tool named ext_a", async () => {
    const env = await external();
    await store.secretScopes.add("EXT_TOKEN", "mcp:ext");
    const r = await buildBotMcpTools({ secretCache: testSecretCache(), oauthKey: null, publicUrl: "", store, botId: botA, caps: ["mcp:ext/a"], mcpBaseUrl: baseUrl, env, allowInsecureLoopback: true, warn: () => {} });
    expect(r.tools.map((t) => t.name)).toEqual(["ext_a"]);
    expect(r.nameToCap.get("ext_a")).toBe("mcp:ext/a");
    await r.close();
  });

  it("non-https external url -> skipped unless loopback is explicitly allowed", async () => {
    const env = await external();
    await store.secretScopes.add("EXT_TOKEN", "mcp:ext");
    const r = await buildBotMcpTools({ secretCache: testSecretCache(), oauthKey: null, publicUrl: "", store, botId: botA, caps: ["mcp:ext/a"], mcpBaseUrl: baseUrl, env, warn: () => {} });
    expect(r.tools).toEqual([]);
    expect(r.warnings.join()).toMatch(/https/);
    await r.close();
  });
});

describe("script timeout bound", () => {
  async function callB(timeoutSec: unknown) {
    await store.mcpTools.upsert({ serverId: "s1", name: "b", kind: "script", spec: { code: "1", inputSchema: schemaAny, timeoutSec } });
    await grantBoth(botA, ["mcp:s1/b"]);
    const client = await rawClient(await store.mcpTokens.issue(botA));
    const r = (await client.callTool({ name: "b", arguments: {} })) as { isError?: boolean };
    await client.close();
    return r;
  }

  it("rejects non-integer or non-positive timeouts without running", async () => {
    for (const t of [0, -1, 1.5, "5"]) expect((await callB(t)).isError).toBe(true);
    expect(runEphemeral).not.toHaveBeenCalled();
  });

  it("clamps timeouts above 120 s", async () => {
    await callB(3600);
    expect(runEphemeral.mock.calls[0]![0].timeoutSec).toBe(120);
  });
});

describe("http tool", () => {
  async function callA(spec: Record<string, unknown>, args: Record<string, unknown> = {}) {
    await store.mcpTools.upsert({ serverId: "s1", name: "a", kind: "http", spec });
    await grantBoth(botA, ["mcp:s1/a"]);
    const client = await rawClient(await store.mcpTokens.issue(botA));
    const r = await client.callTool({ name: "a", arguments: args });
    await client.close();
    return r as { isError?: boolean; content: { type: string; text: string }[] };
  }

  it("secret header without a scope row -> error result, no fetch", async () => {
    const r = await callA(httpSpec("https://api.example.com/x", { headers: { Authorization: "secret:GITHUB_TOKEN" } }));
    expect(r.isError).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("secret header with scope row -> resolved and sent; body returned", async () => {
    await store.secretScopes.add("GITHUB_TOKEN", "mcp:s1");
    const r = await callA(
      httpSpec("https://API.example.com/repos/{owner}", { headers: { Authorization: "secret:GITHUB_TOKEN", Accept: "x" } }),
      { owner: "a b/c" },
    );
    expect(r.isError).toBeFalsy();
    expect(r.content[0]!.text).toBe("remote-body");
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toBe("https://api.example.com/repos/a%20b%2Fc");
    expect(init.headers.Authorization).toBe("ghp_supersecret");
    expect(init.redirect).toBe("manual");
  });

  it("a scheme before the secret ref is kept: Bearer secret:NAME -> Bearer <value>", async () => {
    await store.secretScopes.add("GITHUB_TOKEN", "mcp:s1");
    const r = await callA(httpSpec("https://api.example.com/x", { headers: { Authorization: "Bearer secret:GITHUB_TOKEN" } }));
    expect(r.isError).toBeFalsy();
    expect(fetchSpy.mock.calls[0]![1].headers.Authorization).toBe("Bearer ghp_supersecret");
  });

  it("host not in allowedHosts -> error, no fetch", async () => {
    const r = await callA(httpSpec("https://{h}/x"), { h: "evil.com" });
    expect(r.isError).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("non-https -> error, no fetch", async () => {
    const r = await callA(httpSpec("http://api.example.com/x"));
    expect(r.isError).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("3xx is an error; output is capped at 100 000 chars and masks secrets", async () => {
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://evil.com" } }));
    expect((await callA(httpSpec("https://api.example.com/x"))).isError).toBe(true);
    await store.secretScopes.add("GITHUB_TOKEN", "mcp:s1");
    fetchSpy.mockResolvedValueOnce(new Response("ghp_supersecret" + "x".repeat(200_000)));
    const r = await callA(httpSpec("https://api.example.com/x", { headers: { Authorization: "secret:GITHUB_TOKEN" } }));
    expect(r.content[0]!.text.length).toBeLessThanOrEqual(100_000);
    expect(r.content[0]!.text).not.toContain("ghp_supersecret");
  });
});

describe.runIf(await dockerAvailable())("DockerSandboxProvider.runEphemeral", () => {
  let provider: DockerSandboxProvider;
  beforeAll(() => {
    provider = new DockerSandboxProvider({ socketPath: resolveDockerSocket(), commandTimeoutSec: 30 });
  });
  afterAll(() => undefined);

  it("runs node -e with stdin, no network, and returns stdout", async () => {
    const r = await provider.runEphemeral({
      image: "deepbots-sandbox:dev",
      cmd: ["node", "-e", "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const i=JSON.parse(s);console.log(i.a+i.b)})"],
      stdin: JSON.stringify({ a: 2, b: 3 }),
      timeoutSec: 20,
    });
    expect(r).toMatchObject({ exitCode: 0 });
    expect(r.stdout.trim()).toBe("5");
  });

  it("rejects a timeout outside (0, 120] before creating a container", async () => {
    await expect(provider.runEphemeral({ image: "deepbots-sandbox:dev", cmd: ["true"], stdin: "", timeoutSec: 121 })).rejects.toThrow();
    await expect(provider.runEphemeral({ image: "deepbots-sandbox:dev", cmd: ["true"], stdin: "", timeoutSec: 1.5 })).rejects.toThrow();
  });

  it("times out and reports a non-zero exit", async () => {
    const r = await provider.runEphemeral({ image: "deepbots-sandbox:dev", cmd: ["node", "-e", "setInterval(()=>{},1000)"], stdin: "", timeoutSec: 2 });
    expect(r.exitCode).not.toBe(0);
  });
});
