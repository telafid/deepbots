import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp, type ApiRunner } from "../src/api/server.ts";
import type { McpServerView } from "../src/api/oauth.ts";
import { unseal } from "../src/mcp/oauth/seal.ts";
import type { SecretCache } from "../src/policy/secret-cache.ts";
import type { Store } from "../src/store/port.ts";
import { memStore, testSecretCache } from "./helpers/store.ts";
import { startFakeOAuth, type FakeOAuth } from "./helpers/fake-oauth.ts";

const TOKEN = "op-token-123";
const auth = { Authorization: `Bearer ${TOKEN}` };
const PUBLIC = "http://localhost:8787";
const SUCCESS = "Conectado. Pode fechar esta aba e voltar para a conversa.";
const FAILURE = "Não foi possível conectar. Volte para a conversa e tente de novo.";
const NO_DCR = "o servidor de autorização não aceita registro dinâmico de cliente";

const runner = {
  run: async () => ({ runId: "r", status: "ok", reply: "" }),
  resume: async () => ({ runId: "r", status: "ok", reply: "" }),
} as unknown as ApiRunner;

const key = randomBytes(32);
let store: Store;
let failAudit: (on: boolean) => void;
let cache: SecretCache;
let fake: FakeOAuth;
let clock: number;

const app = (over: { key?: Buffer | null; publicUrl?: string } = {}) => buildApp({
  secretCache: cache, store, runner, apiToken: TOKEN,
  oauth: { key: over.key === undefined ? key : over.key, publicUrl: over.publicUrl ?? PUBLIC, allowLoopbackHttp: true, now: () => clock },
});
type App = ReturnType<typeof app>;

const start = (a: App, id = "ext") => a.request(`/api/mcp-servers/${id}/oauth/start`, { method: "POST", headers: auth });
const callback = (a: App, q: Record<string, string>) => a.request(`/oauth/callback?${new URLSearchParams(q)}`);
const oauthRows = async () => (await store.audit.list()).filter((r) => r.kind === "mcp_oauth").sort((a, b) => a.seq! - b.seq!);

async function startOk(a: App): Promise<{ authorizationUrl: string; authorizationHost: string; state: string }> {
  const res = await start(a);
  expect(res.status).toBe(200);
  const body = await res.json() as { authorizationUrl: string; authorizationHost: string };
  return { ...body, state: new URL(body.authorizationUrl).searchParams.get("state")! };
}

beforeEach(async () => {
  const m = memStore();
  store = m.store;
  failAudit = m.failAuditInserts;
  cache = testSecretCache();
  clock = Date.now();
  fake = await startFakeOAuth();
  await store.mcpServers.create({ id: "ext", name: "Ext", kind: "external", scope: "global", url: fake.mcpUrl, auth: "oauth" });
});

afterEach(async () => {
  await fake.close();
  await store.close();
});

describe("OAuth login", () => {
  it("starts, calls back, connects, and never shows the token", async () => {
    const a = app();
    const s = await startOk(a);
    expect(s.authorizationHost).toBe(new URL(fake.asUrl).host);
    expect(fake.registrations()).toBe(1);
    const { code, state } = await fake.approve(s.authorizationUrl);
    expect(state).toBe(s.state);

    const res = await callback(a, { state, code });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; script-src 'unsafe-inline'");
    const page = await res.text();
    expect(page).toContain(SUCCESS);
    expect(page).toContain("window.close()");
    expect(page).not.toContain(code);

    const row = await store.mcpOAuth.get("ext");
    expect(row?.status).toBe("connected");
    expect((await oauthRows()).map((r) => [r.decision, r.actor, r.tool, r.botId])).toEqual([
      ["started", "operator", "ext", null], ["exchange", "operator", "ext", null], ["connected", "operator", "ext", null],
    ]);

    const tokens = JSON.parse(unseal(key, row!.tokens!)) as { access_token: string; refresh_token: string };
    const audit = JSON.stringify(await store.audit.list());
    const apiAudit = await (await a.request("/api/audit", { headers: auth })).text();
    for (const t of [tokens.access_token, tokens.refresh_token]) {
      expect(audit).not.toContain(t);
      expect(apiAudit).not.toContain(t);
      expect(page).not.toContain(t);
    }
  });

  it("writes the started row before the registration: no row, no registration", async () => {
    failAudit(true);
    const res = await start(app());
    expect(res.status).toBe(500);
    expect(fake.registrations()).toBe(0);
  });

  it("answers the same error page for an unknown, expired, reused or malformed state", async () => {
    const a = app();
    const pages: string[] = [];
    const expectFailure = async (q: Record<string, string>) => {
      const res = await callback(a, q);
      expect(res.status).toBe(400);
      expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; script-src 'unsafe-inline'");
      const page = await res.text();
      expect(page).toContain(FAILURE);
      pages.push(page);
      return page;
    };

    await expectFailure({ state: randomBytes(32).toString("base64url"), code: "c" });

    const late = await startOk(a);
    const lateCode = (await fake.approve(late.authorizationUrl)).code;
    clock += 600_001;
    await expectFailure({ state: late.state, code: lateCode });
    clock -= 600_001;

    const ok = await startOk(a);
    const { code } = await fake.approve(ok.authorizationUrl);
    expect((await callback(a, { state: ok.state, code })).status).toBe(200);
    await expectFailure({ state: ok.state, code });

    await expectFailure({ state: "abc", code: "c" });
    await expectFailure({});
    const xss = await expectFailure({ state: "<script>alert(1)</script>", code: "c" });
    expect(xss).not.toContain("<script>");
    expect(new Set(pages).size).toBe(1);
  });

  it("an authorization error sets error, writes failed, and the page hides the code", async () => {
    const a = app();
    const s = await startOk(a);
    const res = await callback(a, { error: "access_denied", state: s.state });
    expect(res.status).toBe(400);
    const page = await res.text();
    expect(page).toContain(FAILURE);
    expect(page).not.toContain("access_denied");
    expect((await store.mcpOAuth.get("ext"))?.status).toBe("error");
    expect((await oauthRows()).map((r) => r.decision)).toEqual(["started", "failed"]);
  });

  it("refuses a server without dynamic client registration", async () => {
    const noDcr = await startFakeOAuth({ dcr: false });
    try {
      await store.mcpServers.create({ id: "nodcr", name: "N", kind: "external", scope: "global", url: noDcr.mcpUrl, auth: "oauth" });
      const res = await start(app(), "nodcr");
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe(NO_DCR);
      const row = await store.mcpOAuth.get("nodcr");
      expect(row?.status).toBe("error");
      expect(row?.lastError).toBe(NO_DCR);
      expect((await oauthRows()).map((r) => r.decision)).toEqual(["started", "failed"]);
    } finally {
      await noDcr.close();
    }
  });

  it("two starts register one client, and only the newer state finishes", async () => {
    const a = app();
    const first = await startOk(a);
    const second = await startOk(a);
    expect(fake.registrations()).toBe(1);
    expect(second.state).not.toBe(first.state);
    const c1 = await fake.approve(first.authorizationUrl);
    const c2 = await fake.approve(second.authorizationUrl);
    expect((await callback(a, { state: c2.state, code: c2.code })).status).toBe(200);
    expect((await callback(a, { state: c1.state, code: c1.code })).status).toBe(400);
    expect((await store.mcpOAuth.get("ext"))?.status).toBe("connected");
  });

  it("a leftover tab of an older start cannot knock a connected server down", async () => {
    const a = app();
    const first = await startOk(a);
    const second = await startOk(a);
    const c2 = await fake.approve(second.authorizationUrl);
    expect((await callback(a, { state: c2.state, code: c2.code })).status).toBe(200);
    const rows = (await oauthRows()).length;

    const denied = await callback(a, { state: first.state, error: "access_denied" });
    expect(denied.status).toBe(400);
    expect(await denied.text()).toContain(FAILURE);
    expect((await callback(a, { state: first.state, code: "stale-code" })).status).toBe(400);

    expect((await store.mcpOAuth.get("ext"))?.status).toBe("connected");
    expect(await oauthRows()).toHaveLength(rows);
  });

  it("registers again when the public URL changes", async () => {
    await startOk(app());
    await startOk(app({ publicUrl: "http://127.0.0.1:9999" }));
    expect(fake.registrations()).toBe(2);
  });

  it("a callback for a deleted server answers the error page and writes nothing", async () => {
    const a = app();
    const s = await startOk(a);
    const { code } = await fake.approve(s.authorizationUrl);
    await store.mcpServers.delete("ext");
    const before = (await store.audit.list()).length;
    const res = await callback(a, { state: s.state, code });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(FAILURE);
    expect((await store.audit.list()).length).toBe(before);
  });

  it("start refuses an unknown, hosted or secret server without an audit row", async () => {
    await store.mcpServers.create({ id: "hosted", name: "H", kind: "hosted", scope: "global" });
    await store.mcpServers.create({ id: "sec", name: "S", kind: "external", scope: "global", url: "https://s.example/mcp", authSecretRef: "secret:FOO" });
    const a = app();
    expect((await start(a, "nope")).status).toBe(404);
    expect((await start(a, "hosted")).status).toBe(400);
    expect((await start(a, "sec")).status).toBe(400);
    expect(await oauthRows()).toEqual([]);
  });

  it("start without a key answers 409 and asks for DEEPBOTS_OAUTH_KEY", async () => {
    const res = await start(app({ key: null }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("defina DEEPBOTS_OAUTH_KEY no .env");
    expect(await oauthRows()).toEqual([]);
  });

  it("refuses a non-https authorization URL, even with loopback http allowed", async () => {
    const plain = await startFakeOAuth({ authorizationEndpoint: "http://login.example/authorize" });
    try {
      await store.mcpServers.create({ id: "plain", name: "P", kind: "external", scope: "global", url: plain.mcpUrl, auth: "oauth" });
      const res = await start(app(), "plain");
      expect(res.status).toBe(409);
      const text = "a URL de login de login.example não é https";
      expect(((await res.json()) as { error: string }).error).toBe(text);
      const row = await store.mcpOAuth.get("plain");
      expect(row?.status).toBe("error");
      expect(row?.lastError).toBe(text);
      expect(plain.registrations()).toBe(1);
    } finally {
      await plain.close();
    }
  });
});

describe("GET /api/mcp-servers", () => {
  it("lists servers with status, host and bots, and no token", async () => {
    const bot = await store.bots.create({ name: "b", purpose: "p", systemPrompt: "s", model: "" });
    const other = await store.bots.create({ name: "o", purpose: "p", systemPrompt: "s", model: "" });
    await store.grants.add(bot.id, ["mcp:ext/ping"], "operator");
    await store.grants.add(other.id, ["mcp:extra/ping"], "operator");
    await store.mcpServers.create({ id: "hosted", name: "H", kind: "hosted", scope: "global" });
    await store.mcpServers.create({ id: "sec", name: "S", kind: "external", scope: "global", url: "https://s.example/mcp", authSecretRef: "secret:FOO" });

    const a = app();
    const s = await startOk(a);
    const { code, state } = await fake.approve(s.authorizationUrl);
    expect((await callback(a, { state, code })).status).toBe(200);

    const res = await a.request("/api/mcp-servers", { headers: auth });
    expect(res.status).toBe(200);
    const text = await res.text();
    const list = JSON.parse(text) as McpServerView[];
    const ext = list.find((x) => x.id === "ext")!;
    expect(ext).toMatchObject({
      kind: "external", auth: "oauth", status: "connected", host: new URL(fake.mcpUrl).host, bots: [bot.id], toolCount: null, secretName: null,
    });
    expect(ext.connectedAt).toEqual(expect.any(String));
    expect(ext.expiresAt).toEqual(expect.any(Number));
    expect(list.find((x) => x.id === "hosted")).toMatchObject({ kind: "hosted", host: null, toolCount: 0, status: null, bots: [] });
    expect(list.find((x) => x.id === "sec")).toMatchObject({ auth: "secret", secretName: "FOO", status: null });

    const row = (await store.mcpOAuth.get("ext"))!;
    const tokens = JSON.parse(unseal(key, row.tokens!)) as { access_token: string; refresh_token: string };
    expect(text).not.toContain(tokens.access_token);
    expect(text).not.toContain(tokens.refresh_token);
    expect(text).not.toContain(row.tokens!);
    expect(text).not.toContain(row.clientInfo!);
    expect(text).not.toContain("v1.");
  });

  it("needs the operator token", async () => {
    expect((await app().request("/api/mcp-servers")).status).toBe(401);
    expect((await app().request("/api/mcp-servers/ext/oauth/start", { method: "POST" })).status).toBe(401);
  });
});
