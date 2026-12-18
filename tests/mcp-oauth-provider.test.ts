import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import { auth, type OAuthDiscoveryState } from "@modelcontextprotocol/client";
import type { Store } from "../src/store/port.ts";
import type { SecretCache } from "../src/policy/secret-cache.ts";
import { seal, unseal } from "../src/mcp/oauth/seal.ts";
import { guardedFetch } from "../src/mcp/oauth/fetch.ts";
import {
  LoginRequiredError, loginExpiredText, RefreshFailedError, refreshFailedText, storeOAuthProvider, type ProviderMode,
} from "../src/mcp/oauth/provider.ts";
import { memStore, testSecretCache } from "./helpers/store.ts";
import { startFakeOAuth, type FakeOAuth } from "./helpers/fake-oauth.ts";

const REDIRECT = "http://localhost:8787/oauth/callback";
const key = randomBytes(32);
let store: Store;
let cache: SecretCache;
let botId: string;

const provider = (mode: ProviderMode, over: { redirectUrl?: string; scopes?: string[] | null } = {}) => storeOAuthProvider({
  store, serverId: "ext", key, redirectUrl: over.redirectUrl ?? REDIRECT, secretCache: cache, mode, scopes: over.scopes ?? null,
});
const runtime = () => provider({ kind: "runtime", botId });
const login = () => provider({ kind: "login" });
const tokensOf = (sealed: string | null | undefined) => JSON.parse(unseal(key, sealed!)) as Record<string, unknown>;
const discovery = (issuer: string) => ({
  authorizationServerUrl: issuer,
  authorizationServerMetadata: {
    issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, response_types_supported: ["code"],
  },
}) as OAuthDiscoveryState;

async function connect(tokens: Record<string, unknown>) {
  await store.mcpOAuth.saveClient("ext", seal(key, JSON.stringify({ client_id: "c1" })), REDIRECT);
  await store.atomic.finishOAuthLogin("ext", seal(key, JSON.stringify(tokens)), null, {
    kind: "mcp_oauth", tool: "ext", decision: "connected", actor: "operator", botId: null, runId: null, initiator: "manual",
  });
}

beforeEach(async () => {
  ({ store } = memStore());
  cache = testSecretCache();
  botId = (await store.bots.create({ name: "b", purpose: "t", systemPrompt: "t", model: "m" })).id;
  await store.mcpServers.create({ id: "ext", name: "Ext", kind: "external", scope: "global", url: "https://mcp.example/mcp", auth: "oauth" });
});

afterEach(async () => {
  await store.close();
});

describe("guardedFetch", () => {
  let server: ServerType;
  let base: string;
  beforeEach(async () => {
    const app = new Hono();
    app.get("/ok", (c) => c.text("ok"));
    app.get("/moved", (c) => c.redirect("/ok", 302));
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((r) => server.once("listening", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("refuses plain http, except loopback when allowed, and refuses every redirect", async () => {
    await expect(guardedFetch({ allowLoopbackHttp: false })(`${base}/ok`)).rejects.toThrow(/https/);
    await expect(guardedFetch({ allowLoopbackHttp: true })("http://example.com/ok")).rejects.toThrow(/https/);
    const res = await guardedFetch({ allowLoopbackHttp: true })(new URL(`${base}/ok`));
    expect(await res.text()).toBe("ok");
    await expect(guardedFetch({ allowLoopbackHttp: true })(`${base}/moved`, { redirect: "follow" })).rejects.toThrow(/redirect/);
  });
});

describe("storeOAuthProvider, runtime mode", () => {
  it("tokens() unseals the stored tokens and makes them maskable", async () => {
    await connect({ access_token: "at-one", refresh_token: "rt-one", token_type: "Bearer" });
    expect(await runtime().tokens()).toMatchObject({ access_token: "at-one", refresh_token: "rt-one" });
    expect(cache.list()).toEqual(expect.arrayContaining(["at-one", "rt-one"]));
  });

  it("saveTokens writes with the read version, and a lost race rereads without throwing", async () => {
    await connect({ access_token: "at-one", refresh_token: "rt-one", token_type: "Bearer" });
    const p = runtime();
    await p.tokens();
    await p.saveTokens({ access_token: "at-two", refresh_token: "rt-two", token_type: "Bearer", expires_in: 60 });
    const row = await store.mcpOAuth.get("ext");
    expect(row?.version).toBe(2);
    expect(tokensOf(row?.tokens)).toMatchObject({ access_token: "at-two" });
    expect(row?.expiresAt).toBeGreaterThan(Date.now() + 50_000);

    const slow = runtime();
    await slow.tokens({ issuer: "https://a.example" });
    await store.mcpOAuth.saveTokens("ext", seal(key, JSON.stringify({ access_token: "at-other", token_type: "Bearer" })), null, 2);
    await expect(slow.saveTokens({ access_token: "at-lost", token_type: "Bearer" })).resolves.toBeUndefined();
    expect(tokensOf((await store.mcpOAuth.get("ext"))?.tokens)).toMatchObject({ access_token: "at-other" });
    expect(await slow.tokens()).toMatchObject({ access_token: "at-other" });
    expect(cache.list()).toEqual(expect.arrayContaining(["at-two", "at-lost", "at-other"]));
  });

  it("redirectToAuthorization marks the server expired once, as the bot, then throws LoginRequiredError", async () => {
    await connect({ access_token: "at-one", token_type: "Bearer" });
    const p = runtime();
    const err = await Promise.resolve(p.redirectToAuthorization(new URL("https://as.example/authorize"))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LoginRequiredError);
    expect((err as Error).message).toBe(loginExpiredText("ext"));
    expect(await store.mcpOAuth.get("ext")).toMatchObject({ status: "expired", lastError: loginExpiredText("ext") });
    await expect(p.redirectToAuthorization(new URL("https://as.example/authorize"))).rejects.toBeInstanceOf(LoginRequiredError);
    const rows = (await store.audit.list()).filter((r) => r.kind === "mcp_oauth" && r.decision === "expired");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool: "ext", actor: "bot", botId, runId: null, initiator: "manual" });
  });

  it("never registers a client: a missing or stale client is a login-required failure", async () => {
    await connect({ access_token: "at-one", token_type: "Bearer" });
    await expect(provider({ kind: "runtime", botId }, { redirectUrl: "https://new.example/oauth/callback" }).clientInformation())
      .rejects.toBeInstanceOf(LoginRequiredError);
    expect((await store.mcpOAuth.get("ext"))?.status).toBe("expired");
  });
});

describe("storeOAuthProvider, login mode", () => {
  it("buffers tokens, keeps the authorization URL and a stable 43-char state", async () => {
    await connect({ access_token: "at-old", refresh_token: "rt-old", token_type: "Bearer" });
    const p = login();
    expect(await p.tokens()).toBeUndefined();
    await p.saveTokens({ access_token: "at-new", refresh_token: "rt-new", token_type: "Bearer", expires_in: 3600 });
    expect(tokensOf((await store.mcpOAuth.get("ext"))?.tokens)).toMatchObject({ access_token: "at-old" });
    const buffered = p.bufferedTokens();
    expect(tokensOf(buffered?.sealed)).toMatchObject({ access_token: "at-new", refresh_token: "rt-new" });
    expect(buffered?.expiresAt).toBeGreaterThan(Date.now() + 3_500_000);
    expect(cache.list()).toEqual(expect.arrayContaining(["at-new", "rt-new"]));

    expect(p.authorizationUrl()).toBeUndefined();
    await p.redirectToAuthorization(new URL("https://as.example/authorize?x=1"));
    expect(p.authorizationUrl()?.href).toBe("https://as.example/authorize?x=1");
    expect(p.state()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(p.state()).toBe(p.state());
    expect(login().state()).not.toBe(p.state());
  });

  it("stores a fresh client without tokens on a never-connected row", async () => {
    const p = login();
    await p.saveTokens({ access_token: "at-new", token_type: "Bearer" });
    expect((await store.mcpOAuth.get("ext"))?.tokens).toBeNull();
    await p.saveClientInformation!({ client_id: "c9", client_secret: "cs-secret-9", issuer: "https://a.example" });
    expect(await p.clientInformation()).toMatchObject({ client_id: "c9" });
    expect(cache.list()).toContain("cs-secret-9");
    expect(await provider({ kind: "login" }, { redirectUrl: "https://new.example/oauth/callback" }).clientInformation()).toBeUndefined();
  });
});

describe("issuer pin", () => {
  it("runtime refuses a new issuer and sets error; login accepts it and drops the old client", async () => {
    await connect({ access_token: "at-one", token_type: "Bearer" });
    await store.mcpOAuth.saveDiscovery("ext", JSON.stringify(discovery("https://a.example")));
    expect(await runtime().discoveryState!()).toMatchObject({ authorizationServerUrl: "https://a.example" });

    await expect(runtime().saveDiscoveryState!(discovery("https://b.example"))).rejects.toThrow();
    const row = await store.mcpOAuth.get("ext");
    expect(row?.status).toBe("error");
    expect(JSON.parse(row!.discovery!)).toMatchObject({ authorizationServerUrl: "https://a.example" });

    const p = login();
    expect(await p.clientInformation()).toMatchObject({ client_id: "c1" });
    await p.saveDiscoveryState!(discovery("https://b.example"));
    expect(await p.clientInformation()).toBeUndefined();
    expect(await login().clientInformation()).toBeUndefined();
    expect(JSON.parse((await store.mcpOAuth.get("ext"))!.discovery!)).toMatchObject({ authorizationServerUrl: "https://b.example" });
  });
});

describe("auth() against a fake OAuth server", () => {
  let fake: FakeOAuth;
  beforeEach(async () => {
    fake = await startFakeOAuth();
  });
  afterEach(async () => {
    await fake.close();
  });

  it("logs in through two provider instances, refreshes at runtime, and expires on a revoked refresh token", async () => {
    const fetchFn = guardedFetch({ allowLoopbackHttp: true });
    await expect(auth(login(), { serverUrl: fake.mcpUrl, fetchFn: guardedFetch({ allowLoopbackHttp: false }) })).rejects.toThrow(/https/);

    const start = login();
    expect(await auth(start, { serverUrl: fake.mcpUrl, fetchFn })).toBe("REDIRECT");
    const url = start.authorizationUrl()!;
    expect(url.origin).toBe(fake.asUrl);
    expect(fake.registrations()).toBe(1);
    const { code, state } = await fake.approve(url.href);
    expect(state).toBe(start.state());

    const callback = login();
    await callback.saveCodeVerifier(await start.codeVerifier());
    expect(await auth(callback, { serverUrl: fake.mcpUrl, authorizationCode: code, fetchFn })).toBe("AUTHORIZED");
    const buffered = callback.bufferedTokens()!;
    expect((await store.mcpOAuth.get("ext"))?.tokens).toBeNull();
    await store.atomic.finishOAuthLogin("ext", buffered.sealed, buffered.expiresAt, {
      kind: "mcp_oauth", tool: "ext", decision: "connected", actor: "operator", botId: null, runId: null, initiator: "manual",
    });
    const first = tokensOf(buffered.sealed);

    fake.expireAccess();
    expect(await auth(runtime(), { serverUrl: fake.mcpUrl, fetchFn })).toBe("AUTHORIZED");
    const refreshed = await store.mcpOAuth.get("ext");
    expect(refreshed?.version).toBe(2);
    const second = tokensOf(refreshed?.tokens);
    expect(second.access_token).not.toBe(first.access_token);
    expect(cache.list()).toContain(second.access_token);
    expect(fake.registrations()).toBe(1);

    fake.revokeRefresh();
    await expect(auth(runtime(), { serverUrl: fake.mcpUrl, fetchFn })).rejects.toBeInstanceOf(LoginRequiredError);
    expect((await store.mcpOAuth.get("ext"))?.status).toBe("expired");
    expect((await store.audit.list()).filter((r) => r.decision === "expired")).toHaveLength(1);
    expect(fake.registrations()).toBe(1);
  });

  /** Runs the operator login against the fake server and stores the tokens, as Task 4 will. */
  async function loginThroughFake() {
    const fetchFn = guardedFetch({ allowLoopbackHttp: true });
    const start = login();
    await auth(start, { serverUrl: fake.mcpUrl, fetchFn });
    const { code } = await fake.approve(start.authorizationUrl()!.href);
    const callback = login();
    await callback.saveCodeVerifier(await start.codeVerifier());
    await auth(callback, { serverUrl: fake.mcpUrl, authorizationCode: code, fetchFn });
    const buffered = callback.bufferedTokens()!;
    await store.atomic.finishOAuthLogin("ext", buffered.sealed, buffered.expiresAt, {
      kind: "mcp_oauth", tool: "ext", decision: "connected", actor: "operator", botId: null, runId: null, initiator: "manual",
    });
  }
  const expiredRows = async () => (await store.audit.list()).filter((r) => r.decision === "expired");

  it("a transient refresh failure throws RefreshFailedError and leaves the server connected", async () => {
    await loginThroughFake();
    fake.expireAccess();
    fake.failToken(500);
    const fetchFn = guardedFetch({ allowLoopbackHttp: true });
    const err = await auth(runtime(), { serverUrl: fake.mcpUrl, fetchFn }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RefreshFailedError);
    expect((err as Error).message).toBe(refreshFailedText("ext"));
    // A refused fetch is transient too.
    await expect(auth(runtime(), { serverUrl: fake.mcpUrl, fetchFn: guardedFetch({ allowLoopbackHttp: false }) }))
      .rejects.toBeInstanceOf(RefreshFailedError);
    expect((await store.mcpOAuth.get("ext"))?.status).toBe("connected");
    expect(await expiredRows()).toHaveLength(0);

    fake.failToken(null);
    expect(await auth(runtime(), { serverUrl: fake.mcpUrl, fetchFn })).toBe("AUTHORIZED");
  });

  it("two refreshes racing on one provider instance both end authorized, and the server stays connected", async () => {
    await loginThroughFake();
    fake.expireAccess();
    const p = runtime();
    const fetchFn = guardedFetch({ allowLoopbackHttp: true });
    expect(await Promise.all([auth(p, { serverUrl: fake.mcpUrl, fetchFn }), auth(p, { serverUrl: fake.mcpUrl, fetchFn })]))
      .toEqual(["AUTHORIZED", "AUTHORIZED"]);
    expect((await store.mcpOAuth.get("ext"))?.status).toBe("connected");
    expect(await expiredRows()).toHaveLength(0);
  });
});
