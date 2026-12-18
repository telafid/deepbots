import { randomBytes } from "node:crypto";
import { createAgent } from "langchain";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp, type ApiRunner } from "../src/api/server.ts";
import { storeSecrets } from "../src/bots/factory.ts";
import { buildBotMcpTools } from "../src/mcp/client.ts";
import { loginExpiredText, refreshFailedText } from "../src/mcp/oauth/provider.ts";
import { unseal } from "../src/mcp/oauth/seal.ts";
import { policyMiddleware } from "../src/policy/middleware.ts";
import type { SecretCache } from "../src/policy/secret-cache.ts";
import type { Store } from "../src/store/port.ts";
import { memStore, testSecretCache } from "./helpers/store.ts";
import { startFakeOAuth, type FakeOAuth } from "./helpers/fake-oauth.ts";
import { scriptedModel } from "./helpers/scripted-model.ts";

const TOKEN = "op-token-123";
const PUBLIC = "http://localhost:8787";
const SKIP = "mcp server ext skipped: login required";
const MID_RUN = loginExpiredText("ext");

const runner = {
  run: async () => ({ runId: "r", status: "ok", reply: "" }),
  resume: async () => ({ runId: "r", status: "ok", reply: "" }),
} as unknown as ApiRunner;

const key = randomBytes(32);
let store: Store;
let cache: SecretCache;
let fake: FakeOAuth;
let botId: string;

type Tokens = { access_token: string; refresh_token?: string };
const tokensOf = async (): Promise<Tokens> => JSON.parse(unseal(key, (await store.mcpOAuth.get("ext"))!.tokens!)) as Tokens;

/** Drives the operator login through the API until the server is `connected`. */
async function login(): Promise<void> {
  const app = buildApp({
    secretCache: cache, store, runner, apiToken: TOKEN, oauth: { key, publicUrl: PUBLIC, allowLoopbackHttp: true },
  });
  const res = await app.request("/api/mcp-servers/ext/oauth/start", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } });
  const { authorizationUrl } = await res.json() as { authorizationUrl: string };
  const { code, state } = await fake.approve(authorizationUrl);
  expect((await app.request(`/oauth/callback?${new URLSearchParams({ code, state })}`)).status).toBe(200);
  expect((await store.mcpOAuth.get("ext"))?.status).toBe("connected");
}

async function setup(opts: { refreshToken?: boolean } = {}): Promise<void> {
  fake = await startFakeOAuth(opts);
  // The secret ref must never become a header of an OAuth server.
  await store.mcpServers.create({
    id: "ext", name: "Ext", kind: "external", scope: "global", url: fake.mcpUrl, auth: "oauth", authSecretRef: "secret:EXT_TOKEN",
  });
  await store.secretScopes.add("EXT_TOKEN", "mcp:ext");
}

const build = (over: { key?: Buffer | null; warn?: (m: string) => void } = {}) => buildBotMcpTools({
  store, botId, caps: ["mcp:ext/ping"], mcpBaseUrl: "http://127.0.0.1:1", env: { EXT_TOKEN: "static-secret-value" },
  secretCache: cache, allowInsecureLoopback: true, oauthKey: over.key === undefined ? key : over.key, publicUrl: PUBLIC,
  warn: over.warn ?? (() => {}),
});

const callPing = async (tools: Awaited<ReturnType<typeof build>>["tools"], id = "c1") =>
  tools[0]!.invoke({ name: "ext_ping", args: {}, id, type: "tool_call" });

const expiredRows = async () => (await store.audit.list()).filter((r) => r.kind === "mcp_oauth" && r.decision === "expired");

beforeEach(async () => {
  ({ store } = memStore());
  cache = testSecretCache();
  botId = (await store.bots.create({ name: "b", purpose: "t", systemPrompt: "t", model: "m" })).id;
});

afterEach(async () => {
  await fake?.close();
  await store.close();
});

describe("OAuth servers in bot runs", () => {
  it("lists and calls a granted tool with the stored access token, never the secret ref", async () => {
    await setup();
    await login();
    const r = await build();
    try {
      expect(r.warnings).toEqual([]);
      expect(r.tools.map((t) => t.name)).toEqual(["ext_ping"]);
      const out = await callPing(r.tools);
      expect(JSON.stringify(out.content)).toContain("pong");
      const { access_token } = await tokensOf();
      const seen = fake.mcpAuthorizations();
      expect(seen).toContain(`Bearer ${access_token}`);
      expect(seen.some((h) => h.includes("static-secret-value"))).toBe(false);
    } finally {
      await r.close();
    }
  });

  it("refreshes an expired access token, saves the new version and remembers the new token", async () => {
    await setup();
    await login();
    const r = await build();
    try {
      const before = (await store.mcpOAuth.get("ext"))!.version;
      fake.expireAccess();
      const out = await callPing(r.tools);
      expect(JSON.stringify(out.content)).toContain("pong");
      expect((await store.mcpOAuth.get("ext"))!.version).toBe(before + 1);
      const { access_token, refresh_token } = await tokensOf();
      expect(cache.list()).toContain(access_token);
      expect(cache.list()).toContain(refresh_token);
    } finally {
      await r.close();
    }
  });

  it("a build that starts with an expired access token refreshes and lists the tool", async () => {
    await setup();
    await login();
    const before = (await store.mcpOAuth.get("ext"))!.version;
    fake.expireAccess();
    const r = await build();
    try {
      expect(r.warnings).toEqual([]);
      expect(r.tools.map((t) => t.name)).toEqual(["ext_ping"]);
      expect((await store.mcpOAuth.get("ext"))!.version).toBe(before + 1);
    } finally {
      await r.close();
    }
  });

  it("a transient refresh failure fails the call with its own text and keeps the server connected", async () => {
    await setup();
    await login();
    const r = await build();
    try {
      fake.expireAccess();
      fake.failToken(500);
      const model = scriptedModel([{ toolCalls: [{ name: "ext_ping", args: {} }] }, { text: "done" }]);
      const agent = createAgent({
        model, tools: r.tools,
        middleware: [policyMiddleware({
          store, botId, runId: () => "r1", initiator: "manual", allowed: new Set(["ext_ping"]), secrets: () => cache.list(),
        })],
      });
      const out = await agent.invoke({ messages: [{ role: "user", content: "go" }] });
      expect(out.messages.at(-1)?.content).toBe("done");
      const rows = (await store.audit.list()).filter((x) => x.kind === "tool_result" && x.tool === "ext_ping");
      expect(rows.map((x) => [x.decision, x.reason])).toEqual([["error", refreshFailedText("ext")]]);
      expect((await store.mcpOAuth.get("ext"))?.status).toBe("connected");
      expect(await expiredRows()).toHaveLength(0);

      fake.failToken(null);
      expect(JSON.stringify((await callPing(r.tools, "c2")).content)).toContain("pong");
    } finally {
      await r.close();
    }
  });

  // An OAuth error code at refresh other than the ones `auth()` recovers must not escape raw: a
  // transient one keeps the server connected, any other one is definitive and expires it.
  const refreshCases = [
    { code: "temporarily_unavailable", status: 503, text: refreshFailedText("ext"), after: "connected", expired: 0 },
    { code: "invalid_scope", status: 400, text: MID_RUN, after: "expired", expired: 1 },
    { code: "unsupported_grant_type", status: 400, text: MID_RUN, after: "expired", expired: 1 },
  ] as const;

  it.each(refreshCases)("a refresh answered $code mid-run fails the call with its text and the run goes on", async (c) => {
    await setup();
    await login();
    const r = await build();
    try {
      fake.expireAccess();
      fake.tokenError(c.code, c.status);
      const model = scriptedModel([{ toolCalls: [{ name: "ext_ping", args: {} }] }, { text: "done" }]);
      const agent = createAgent({
        model, tools: r.tools,
        middleware: [policyMiddleware({
          store, botId, runId: () => "r1", initiator: "manual", allowed: new Set(["ext_ping"]), secrets: () => cache.list(),
        })],
      });
      const out = await agent.invoke({ messages: [{ role: "user", content: "go" }] });
      expect(out.messages.at(-1)?.content).toBe("done");
      const rows = (await store.audit.list()).filter((x) => x.kind === "tool_result" && x.tool === "ext_ping");
      expect(rows.map((x) => [x.decision, x.reason])).toEqual([["error", c.text]]);
      expect((await store.mcpOAuth.get("ext"))?.status).toBe(c.after);
      expect(await expiredRows()).toHaveLength(c.expired);
    } finally {
      await r.close();
    }
  });

  it.each(refreshCases)("a refresh answered $code at build skips only that server", async (c) => {
    await setup();
    await login();
    fake.expireAccess();
    fake.tokenError(c.code, c.status);
    const r = await build();
    try {
      expect(r.tools).toEqual([]);
      expect(r.warnings).toEqual([SKIP]);
      expect((await store.mcpOAuth.get("ext"))?.status).toBe(c.after);
      expect(await expiredRows()).toHaveLength(c.expired);
    } finally {
      await r.close();
    }
  });

  it("parallel calls after the access token expired share one refresh and keep the server connected", async () => {
    await setup();
    await login();
    const r1 = await build();
    const r2 = await build();
    try {
      const before = (await store.mcpOAuth.get("ext"))!.version;
      fake.expireAccess();
      const results = await Promise.allSettled([
        callPing(r1.tools, "c1"), callPing(r1.tools, "c2"), callPing(r1.tools, "c3"), callPing(r2.tools, "c4"), callPing(r2.tools, "c5"),
      ]);
      for (const res of results) {
        expect(res.status).toBe("fulfilled");
        expect(JSON.stringify((res as PromiseFulfilledResult<{ content: unknown }>).value.content)).toContain("pong");
      }
      expect((await store.mcpOAuth.get("ext"))?.status).toBe("connected");
      expect(await expiredRows()).toHaveLength(0);
      // No refresh ever replayed a refresh token another one had already used. A 401 that lands after
      // the shared refresh finished may refresh again, but with the newest refresh token.
      expect(fake.refreshRejections()).toBe(0);
      expect((await store.mcpOAuth.get("ext"))!.version).toBeGreaterThan(before);
    } finally {
      await r1.close();
      await r2.close();
    }
  });

  it("a dead grant found while listing at build skips that server and keeps the others", async () => {
    await setup();
    await login();
    // A second, secret-authenticated server that must survive the OAuth server's failure.
    const app = new Hono();
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "plain", version: "0.1.0" });
      server.registerTool("hello", { description: "Says hi" }, async () => ({ content: [{ type: "text", text: "hi" }] }));
      return server;
    }, { responseMode: "json" });
    app.all("/mcp", async (c) => (c.req.header("authorization") === "Bearer static-secret-value"
      ? handler.fetch(c.req.raw)
      : new Response("nope", { status: 403 })));
    const plain: ServerType = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((res) => plain.once("listening", () => res()));
    try {
      const url = `http://127.0.0.1:${(plain.address() as AddressInfo).port}/mcp`;
      await store.mcpServers.create({ id: "plain", name: "Plain", kind: "external", scope: "global", url, authSecretRef: "secret:EXT_TOKEN" });
      await store.secretScopes.add("EXT_TOKEN", "mcp:plain");
      fake.expireAccess();
      fake.revokeRefresh();
      const warned: string[] = [];
      const r = await buildBotMcpTools({
        store, botId, caps: ["mcp:ext/ping", "mcp:plain/hello"], mcpBaseUrl: "http://127.0.0.1:1", env: { EXT_TOKEN: "static-secret-value" },
        secretCache: cache, allowInsecureLoopback: true, oauthKey: key, publicUrl: PUBLIC, warn: (m) => warned.push(m),
      });
      try {
        expect(r.tools.map((t) => t.name)).toEqual(["plain_hello"]);
        expect(r.warnings).toEqual([SKIP]);
        expect(warned).toEqual([SKIP]);
        expect([...r.nameToCap.keys()]).toEqual(["plain_hello"]);
        expect(JSON.stringify((await r.tools[0]!.invoke({ name: "plain_hello", args: {}, id: "h1", type: "tool_call" })).content)).toContain("hi");
        expect((await store.mcpOAuth.get("ext"))?.status).toBe("expired");
        expect(await expiredRows()).toHaveLength(1);
      } finally {
        await r.close();
      }
    } finally {
      await new Promise<void>((res) => plain.close(() => res()));
    }
  });

  it("a dead grant mid-run fails the call with the login text, keeps the run going and expires the server once", async () => {
    await setup();
    await login();
    const r = await build();
    try {
      fake.expireAccess();
      fake.revokeRefresh();
      const model = scriptedModel([
        { toolCalls: [{ name: "ext_ping", args: {} }] },
        { toolCalls: [{ name: "ext_ping", args: {} }] },
        { text: "done" },
      ]);
      const agent = createAgent({
        model, tools: r.tools,
        middleware: [policyMiddleware({
          store, botId, runId: () => "r1", initiator: "manual", allowed: new Set(["ext_ping"]), secrets: () => cache.list(),
        })],
      });
      const out = await agent.invoke({ messages: [{ role: "user", content: "go" }] });
      expect(out.messages.at(-1)?.content).toBe("done");
      const results = out.messages.filter((m: any) => m.getType() === "tool");
      expect(results).toHaveLength(2);
      for (const m of results) {
        expect((m as any).status).toBe("error");
        expect(String(m.content)).toContain(MID_RUN);
      }
      const rows = (await store.audit.list()).filter((x) => x.kind === "tool_result" && x.tool === "ext_ping");
      expect(rows.map((x) => [x.decision, x.reason])).toEqual([["error", MID_RUN], ["error", MID_RUN]]);
      expect((await store.mcpOAuth.get("ext"))?.status).toBe("expired");
      const expired = await expiredRows();
      expect(expired).toHaveLength(1);
      expect(expired[0]!.botId).toBe(botId);
    } finally {
      await r.close();
    }
  });

  it("skips a server whose access token ran out with no refresh token, and expires it", async () => {
    await setup({ refreshToken: false });
    await login();
    const row = (await store.mcpOAuth.get("ext"))!;
    expect(await store.mcpOAuth.saveTokens("ext", row.tokens!, Date.now() - 1000, row.version)).toBe(true);
    const warned: string[] = [];
    const r = await build({ warn: (m) => warned.push(m) });
    expect(r.tools).toEqual([]);
    expect(r.warnings).toEqual([SKIP]);
    expect(warned).toEqual([SKIP]);
    expect((await store.mcpOAuth.get("ext"))?.status).toBe("expired");
    const expired = await expiredRows();
    expect(expired.map((x) => [x.actor, x.botId, x.runId, x.initiator])).toEqual([["bot", botId, null, "manual"]]);
    await r.close();
  });

  it("skips a server that is not connected, or when there is no key, with the login warning", async () => {
    await setup();
    const r1 = await build();
    expect(r1.tools).toEqual([]);
    expect(r1.warnings).toEqual([SKIP]);
    await r1.close();

    await login();
    const r2 = await build({ key: null });
    expect(r2.tools).toEqual([]);
    expect(r2.warnings).toEqual([SKIP]);
    await r2.close();
    expect(fake.mcpAuthorizations()).toEqual([]);
  });

  it("storeSecrets unseals every stored token, and none without a key", async () => {
    await setup();
    await login();
    const { access_token, refresh_token } = await tokensOf();
    const withKey = await storeSecrets(store, {}, key);
    expect(withKey).toContain(access_token);
    expect(withKey).toContain(refresh_token);
    const without = await storeSecrets(store, {}, null);
    expect(without).not.toContain(access_token);
    expect(without).not.toContain(refresh_token);
    // A row sealed under another key is skipped, not a failed load.
    expect(await storeSecrets(store, {}, randomBytes(32))).not.toContain(access_token);
  });
});
