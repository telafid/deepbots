import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp, type ApiRunner } from "../src/api/server.ts";
import { sweepInterruptedRuns } from "../src/bots/recovery.ts";
import { runCli } from "../src/cli/main.ts";
import { loadCliConfig, loadConfig, resolveSecret } from "../src/config/env.ts";
import { SecretCache } from "../src/policy/secret-cache.ts";
import type { RunInput, RunOutcome } from "../src/bots/runner.ts";
import { NotPendingError } from "../src/store/errors.ts";
import type { Store } from "../src/store/port.ts";
import { memStore, testSecretCache } from "./helpers/store.ts";

const TOKEN = "op-token-123";
const auth = { Authorization: `Bearer ${TOKEN}` };
const jsonHeaders = { ...auth, "Content-Type": "application/json" };

class FakeRunner implements ApiRunner {
  calls: Array<{ botId: string; input: RunInput }> = [];
  resumes: Array<{ id: string; decision: string; by: string }> = [];
  outcome: RunOutcome = { runId: "r1", status: "ok", reply: "done" };
  resumeError?: Error;
  async run(botId: string, input: RunInput): Promise<RunOutcome> {
    this.calls.push({ botId, input });
    return this.outcome;
  }
  async resume(id: string, decision: "approve" | "reject", by: string): Promise<RunOutcome> {
    if (this.resumeError) throw this.resumeError;
    this.resumes.push({ id, decision, by });
    return { runId: "r1", status: "ok", reply: "resumed" };
  }
}

let store: Store;
let runner: FakeRunner;
let app: ReturnType<typeof buildApp>;

beforeEach(async () => {
  ({ store } = memStore());
  runner = new FakeRunner();
  app = buildApp({ secretCache: testSecretCache(["sup3rs3cret"]), store, runner, apiToken: TOKEN });
  await store.bots.create({ id: "x", name: "X", purpose: "p", systemPrompt: "s", model: "" });
});

async function pendingApproval(status: "pending" | "approved" | "expired" = "pending") {
  const run = await store.runs.start({ botId: "x", threadId: "bot:x:main", initiator: "manual" });
  await store.runs.setStatus(run.id, "waiting_approval");
  const a = await store.approvals.create({ runId: run.id, botId: "x", tool: "execute", args: {} });
  if (status === "approved") await store.approvals.decide(a.id, "approved", "operator");
  if (status === "expired") await store.approvals.expireOlderThan(-1000);
  return a;
}

describe("auth", () => {
  it("returns 401 without a token", async () => {
    const res = await app.request("/api/bots");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });
  it("returns 401 with a wrong token of any length", async () => {
    for (const t of ["nope", `${TOKEN}x`, TOKEN.slice(0, -1)]) {
      const res = await app.request("/api/bots", { headers: { Authorization: `Bearer ${t}` } });
      expect(res.status).toBe(401);
    }
  });
  it("accepts the operator token", async () => {
    const res = await app.request("/api/bots", { headers: auth });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any[]).map((b: any) => b.id)).toEqual(["x"]);
  });
  it("refuses to build without a token", () => {
    expect(() => buildApp({ secretCache: testSecretCache(), store, runner, apiToken: "" })).toThrow(/DEEPBOTS_API_TOKEN/);
  });
  it("answers unknown routes with JSON", async () => {
    const res = await app.request("/api/nope", { headers: auth });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
  });
});

describe("bots", () => {
  it("GET /api/bots/:id returns bot and grants, 404 when missing", async () => {
    await store.grants.add("x", ["fs.read"], "operator");
    const res = await app.request("/api/bots/x", { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.bot.id).toBe("x");
    expect(body.grants).toEqual(["fs.read"]);
    expect((await app.request("/api/bots/zzz", { headers: auth })).status).toBe(404);
  });

  it("POST /api/bots/:id/run returns the runner outcome", async () => {
    runner.outcome = { runId: "r9", status: "waiting_approval", approvalId: "a1" };
    const res = await app.request("/api/bots/x/run", {
      method: "POST", headers: jsonHeaders, body: JSON.stringify({ message: "hi", session: "isolated" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ runId: "r9", status: "waiting_approval", approvalId: "a1" });
    expect(runner.calls).toEqual([{ botId: "x", input: { message: "hi", session: "isolated", initiator: "manual" } }]);
  });

  it("POST /api/bots/:id/run validates input", async () => {
    const post = (id: string, body: string) =>
      app.request(`/api/bots/${id}/run`, { method: "POST", headers: jsonHeaders, body });
    expect((await post("x", "{bad")).status).toBe(400);
    expect((await post("x", JSON.stringify({ message: "" }))).status).toBe(400);
    expect((await post("x", JSON.stringify({ message: "hi", session: "other" }))).status).toBe(400);
    expect((await post("nope", JSON.stringify({ message: "hi" }))).status).toBe(404);
    expect(runner.calls).toEqual([]);
  });

  it("masks secrets in error responses", async () => {
    runner.run = async () => { throw new Error("boom sup3rs3cret"); };
    const res = await app.request("/api/bots/x/run", { method: "POST", headers: jsonHeaders, body: JSON.stringify({ message: "hi" }) });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("sup3rs3cret");
    expect(JSON.parse(text).error).toBeTypeOf("string");
  });
});

describe("architect", () => {
  it("POST /api/architect/chat runs the architect on its own thread", async () => {
    const send = (body: unknown) =>
      app.request("/api/architect/chat", { method: "POST", headers: jsonHeaders, body: JSON.stringify(body) });
    expect((await send({ message: "make a bot" })).status).toBe(200);
    expect((await send({ message: "again", threadId: "t-1" })).status).toBe(200);
    expect((await send({ message: "x", threadId: "../other" })).status).toBe(400);
    expect(runner.calls.map((c) => [c.botId, c.input.threadId])).toEqual([
      ["architect", "bot:architect:main"],
      ["architect", "bot:architect:t-1"],
    ]);
  });
});

describe("approvals", () => {
  it("GET /api/approvals lists pending ones", async () => {
    const a = await pendingApproval();
    const res = await app.request("/api/approvals", { headers: auth });
    expect(((await res.json()) as any[]).map((x: any) => x.id)).toEqual([a.id]);
  });

  it("POST /api/approvals/:id calls runner.resume", async () => {
    const a = await pendingApproval();
    const res = await app.request(`/api/approvals/${a.id}`, {
      method: "POST", headers: jsonHeaders, body: JSON.stringify({ decision: "approve" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ runId: "r1", status: "ok", reply: "resumed" });
    expect(runner.resumes).toEqual([{ id: a.id, decision: "approve", by: "operator" }]);
  });

  it("returns 400 for a bad decision, 404 when missing, 409 when not pending", async () => {
    const post = (id: string, decision: unknown) =>
      app.request(`/api/approvals/${id}`, { method: "POST", headers: jsonHeaders, body: JSON.stringify({ decision }) });
    const a = await pendingApproval();
    expect((await post(a.id, "maybe")).status).toBe(400);
    expect((await post("missing", "approve")).status).toBe(404);
    expect((await post((await pendingApproval("approved")).id, "reject")).status).toBe(409);
    expect((await post((await pendingApproval("expired")).id, "approve")).status).toBe(409);
    expect(runner.resumes).toEqual([]);
  });

  it("maps an expired outcome from resume (lost race with the sweep) to 409", async () => {
    const a = await pendingApproval();
    runner.resume = async () => ({ runId: "r1", status: "expired", approvalId: a.id });
    const res = await app.request(`/api/approvals/${a.id}`, {
      method: "POST", headers: jsonHeaders, body: JSON.stringify({ decision: "approve" }),
    });
    expect(res.status).toBe(409);
  });

  it("maps a NotPendingError from the store to 409", async () => {
    const a = await pendingApproval();
    runner.resumeError = new NotPendingError(`approval ${a.id} is not pending`);
    const res = await app.request(`/api/approvals/${a.id}`, {
      method: "POST", headers: jsonHeaders, body: JSON.stringify({ decision: "reject" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "approval is not pending" });
  });
});

describe("audit and automations", () => {
  it("GET /api/audit filters by bot and clamps limit", async () => {
    for (let i = 0; i < 3; i++) {
      await store.audit.append({ ts: new Date().toISOString(), botId: i === 0 ? "y" : "x", runId: null, actor: "operator", initiator: "manual", kind: "grant" });
    }
    const all = (await (await app.request("/api/audit?limit=0", { headers: auth })).json()) as { entries: unknown[] };
    expect(all.entries).toHaveLength(1);
    const byBot = (await (await app.request("/api/audit?botId=x&limit=9999", { headers: auth })).json()) as { entries: unknown[] };
    expect(byBot.entries).toHaveLength(2);
    expect((await app.request("/api/audit?limit=abc", { headers: auth })).status).toBe(200);
  });

  it("audit returns entries and head", async () => {
    const base = { ts: new Date().toISOString(), botId: "x", runId: null, actor: "operator", initiator: "manual", kind: "grant" } as const;
    await store.audit.append(base);
    const seq = await store.audit.append({ ...base, reason: "near sup3rs3cret" });
    const body = (await (await app.request("/api/audit", { headers: auth })).json()) as { entries: { seq: number; reason?: string }[]; head: string };
    expect(body.entries.map((e) => e.seq)).toEqual([seq, seq - 1]);
    expect(body.entries[0]!.reason).not.toContain("sup3rs3cret");
    expect(body.head).toBe(String(seq));
  });

  it("GET /api/automations lists automations", async () => {
    const res = await app.request("/api/automations", { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });
});

describe("policy and secret scopes", () => {
  it("POST /api/policy/deny validates and audits", async () => {
    const post = (capability: unknown) =>
      app.request("/api/policy/deny", { method: "POST", headers: jsonHeaders, body: JSON.stringify({ capability }) });
    expect((await post("rm -rf")).status).toBe(400);
    expect((await post("shell")).status).toBe(200);
    expect(await store.globalPolicy.denies()).toEqual(["shell"]);
    const row = (await store.audit.list())[0]!;
    expect(row).toMatchObject({ actor: "operator", initiator: "manual", kind: "revoke", tool: "global_policy.deny", args: { capability: "shell" } });
  });

  it("POST /api/secrets/:name/scopes validates and audits without values", async () => {
    const post = (name: string, scope: unknown) =>
      app.request(`/api/secrets/${name}/scopes`, { method: "POST", headers: jsonHeaders, body: JSON.stringify({ scope }) });
    expect((await post("lower", "mcp:srv")).status).toBe(400);
    expect((await post("GITHUB_TOKEN", "mcp:Bad Id")).status).toBe(400);
    expect((await post("GITHUB_TOKEN", "fs.read")).status).toBe(400);
    expect((await post("GITHUB_TOKEN", "host.git:")).status).toBe(400);
    const ok = await post("GITHUB_TOKEN", "host.git:github.com/acme/*");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ secret: "GITHUB_TOKEN", scope: "host.git:github.com/acme/*" });
    expect((await post("GITHUB_TOKEN", "mcp:srv-1")).status).toBe(200);
    expect(await store.secretScopes.allowed("GITHUB_TOKEN", "host.git:github.com/acme/*")).toBe(true);
    expect(await store.secretScopes.allowed("GITHUB_TOKEN", "mcp:srv-1")).toBe(true);
    expect((await store.audit.list())[0]).toMatchObject({ actor: "operator", kind: "grant", tool: "secret_scope", args: { secret: "GITHUB_TOKEN", scope: "mcp:srv-1" } });
  });

  it("masks a newly scoped secret in the very next response, without waiting for the timer", async () => {
    const env = { CACHE_TEST_KEY: "fresh-scoped-value-77" };
    const cache = new SecretCache(async () => {
      const out: string[] = [];
      for (const n of await store.secretScopes.names()) {
        try { out.push(resolveSecret(`secret:${n}`, env)); } catch { /* unset */ }
      }
      return out;
    }, []);
    await cache.refresh();
    const cached = buildApp({ store, runner, apiToken: TOKEN, secretCache: cache });
    await store.audit.append({ ts: new Date().toISOString(), botId: "x", runId: null, actor: "bot", initiator: "manual", kind: "tool_call", tool: "t", args: { out: "fresh-scoped-value-77" } });
    const before = JSON.stringify(await (await cached.request("/api/audit", { headers: auth })).json());
    expect(before).toContain("fresh-scoped-value-77");
    const res = await cached.request("/api/secrets/CACHE_TEST_KEY/scopes", { method: "POST", headers: jsonHeaders, body: JSON.stringify({ scope: "mcp:srv-1" }) });
    expect(res.status).toBe(200);
    const after = JSON.stringify(await (await cached.request("/api/audit", { headers: auth })).json());
    expect(after).not.toContain("fresh-scoped-value-77");
  });
});

describe("startup sweep", () => {
  it("marks running runs as error and leaves waiting ones alone", async () => {
    const r1 = await store.runs.start({ botId: "x", threadId: "bot:x:main", initiator: "scheduled" });
    const r2 = await store.runs.start({ botId: "x", threadId: "bot:x:b", initiator: "manual" });
    await store.runs.setStatus(r2.id, "waiting_approval");
    await store.approvals.create({ runId: r2.id, botId: "x", tool: "execute", args: {} }); // a waiting run always has a pending approval
    const r3 = await store.runs.start({ botId: "x", threadId: "bot:x:c", initiator: "manual" });
    await store.runs.finish(r3.id, "ok");

    expect(await sweepInterruptedRuns(store)).toBe(1);
    expect(await store.runs.get(r1.id)).toMatchObject({ status: "error", error: "interrupted by restart" });
    expect((await store.runs.get(r2.id))!.status).toBe("waiting_approval");
    expect((await store.runs.get(r3.id))!.status).toBe("ok");
    expect((await store.audit.list())[0]).toMatchObject({ runId: r1.id, actor: "operator", initiator: "scheduled", kind: "run_end", decision: "error", reason: "interrupted by restart" });
    expect(await sweepInterruptedRuns(store)).toBe(0);
  });
});

describe("cli", () => {
  type Call = { url: string; init: RequestInit };
  function fakeFetch(status: number, body: unknown, calls: Call[]): typeof fetch {
    return (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;
  }

  it("reads url and token from env", () => {
    expect(loadCliConfig({ DEEPBOTS_API_TOKEN: "t" })).toEqual({ url: "http://localhost:8787", token: "t" });
    expect(loadCliConfig({ DEEPBOTS_API_PORT: "9000" }).url).toBe("http://localhost:9000");
    expect(loadCliConfig({ DEEPBOTS_URL: "http://h:1/" }).url).toBe("http://h:1");
  });

  it("shows the cause code when fetch fails", async () => {
    const err: string[] = [];
    const failing = (async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" }) });
    }) as unknown as typeof fetch;
    const io = { url: "http://api", token: TOKEN, fetch: failing, out: () => {}, err: (s: string) => err.push(s) };
    expect(await runCli(["bots"], io)).toBe(1);
    expect(err[0]).toContain("UND_ERR_HEADERS_TIMEOUT");
  });

  it("maps commands to API calls", async () => {
    const calls: Call[] = [];
    const out: string[] = [];
    const io = { url: "http://api", token: TOKEN, fetch: fakeFetch(200, [{ id: "x" }], calls), out: (s: string) => out.push(s), err: () => {} };
    expect(await runCli(["bots"], io)).toBe(0);
    expect(await runCli(["approve", "a1"], io)).toBe(0);
    expect(await runCli(["audit", "--bot", "x"], io)).toBe(0);
    expect(await runCli(["run", "x", "oi"], io)).toBe(0);
    expect(await runCli(["secret-scope", "GITHUB_TOKEN", "mcp:srv"], io)).toBe(0);
    expect(calls.map((c) => `${c.init.method ?? "GET"} ${c.url}`)).toEqual([
      "GET http://api/api/bots",
      "POST http://api/api/approvals/a1",
      "GET http://api/api/audit?botId=x",
      "POST http://api/api/bots/x/run",
      "POST http://api/api/secrets/GITHUB_TOKEN/scopes",
    ]);
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ decision: "approve" });
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(out[0]).toBe(JSON.stringify([{ id: "x" }], null, 2));
  });

  it("audit prints the entries, not the head", async () => {
    const out: string[] = [];
    const io = { url: "http://api", token: TOKEN, fetch: fakeFetch(200, { entries: [{ seq: 1 }], head: "1" }, []), out: (s: string) => out.push(s), err: () => {} };
    expect(await runCli(["audit"], io)).toBe(0);
    expect(out[0]).toBe(JSON.stringify([{ seq: 1 }], null, 2));
  });

  it("db migrate with SQLite says the migration runs at startup, without a token or the API", async () => {
    const out: string[] = [];
    const calls: Call[] = [];
    const io = {
      url: "http://api", token: "", fetch: fakeFetch(200, {}, calls), out: (s: string) => out.push(s), err: () => {},
      config: () => loadConfig({ DEEPBOTS_DATA_DIR: "/tmp/unused" }),
    };
    expect(await runCli(["db", "migrate"], io)).toBe(0);
    expect(out[0]).toMatch(/SQLite.*partida/);
    expect(calls).toEqual([]);
  });

  it("exits 1 with the error message on HTTP error", async () => {
    const errs: string[] = [];
    const io = { url: "http://api", token: TOKEN, fetch: fakeFetch(409, { error: "approval is not pending" }, []), out: () => {}, err: (s: string) => errs.push(s) };
    expect(await runCli(["reject", "a1"], io)).toBe(1);
    expect(errs.join("\n")).toContain("approval is not pending");
  });

  it("exits 1 with usage on unknown command", async () => {
    const errs: string[] = [];
    const io = { url: "http://api", token: TOKEN, fetch: fakeFetch(200, {}, []), out: () => {}, err: (s: string) => errs.push(s) };
    expect(await runCli(["what"], io)).toBe(1);
    expect(errs.join("\n")).toMatch(/Uso/);
  });
});

describe("console API", () => {
  it("async run answers 202 with the runId handed to the runner", async () => {
    const res = await app.request("/api/bots/x/run", {
      method: "POST", headers: jsonHeaders, body: JSON.stringify({ message: "hi", async: true }),
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as any;
    expect(body.status).toBe("running");
    expect((runner.calls[0]!.input as any).runId).toBe(body.runId);
  });

  it("GET /api/events streams audit rows after the cursor", async () => {
    const base = { ts: new Date().toISOString(), botId: "x", runId: "r", actor: "bot", initiator: "manual", kind: "tool_call", tool: "execute" } as const;
    await store.audit.append(base);
    const seq = await store.audit.append({ ...base, tool: "later" });
    const ctl = new AbortController();
    const res = await app.request(`/api/events?after=${seq - 1}`, { headers: auth, signal: ctl.signal });
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    const chunk = new TextDecoder().decode((await res.body!.getReader().read()).value);
    ctl.abort();
    expect(chunk).toContain("event: audit");
    expect(chunk).toContain(`id: ${seq}`);
    expect(chunk).toContain('"tool":"later"');
  });

  it("events reject a malformed cursor with 400", async () => {
    for (const bad of ["abc", "1.2", "-1", "99999999999999999999"]) {
      const res = await app.request(`/api/events?after=${encodeURIComponent(bad)}`, { headers: auth });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "cursor inválido" });
    }
    const res = await app.request("/api/events", { headers: { ...auth, "Last-Event-ID": "x1" } });
    expect(res.status).toBe(400);
  });

  it("GET /api/events/lag is 0 with SQLite", async () => {
    expect(await (await app.request("/api/events/lag", { headers: auth })).json()).toEqual({ lagMs: 0 });
  });

  it("a store error ends /api/events with one masked log line and no raw text to the client", async () => {
    store.audit.feed = async () => { throw new Error("feed failed near sup3rs3cret"); };
    const logs: unknown[][] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { logs.push(a); });
    try {
      const res = await app.request("/api/events", { headers: auth });
      const body = await res.text();
      expect(body).not.toContain("sup3rs3cret");
      expect(body).not.toContain("feed failed");
      expect(logs).toHaveLength(1);
      const line = logs[0]!.map(String).join(" ");
      expect(line).toContain("***");
      expect(line).not.toContain("sup3rs3cret");
    } finally {
      spy.mockRestore();
    }
  });

  it("closeStreams ends an open /api/events stream", async () => {
    const res = await app.request("/api/events", { headers: auth });
    const reader = res.body!.getReader();
    app.closeStreams();
    let done = false;
    while (!done) done = (await reader.read()).done;
    expect(done).toBe(true);
  });

  it("an async run that fails before the runner audits still gets a masked run_end; drain waits for it", async () => {
    runner.run = async () => { throw new Error("run_start write failed near sup3rs3cret"); };
    const res = await app.request("/api/bots/x/run", {
      method: "POST", headers: jsonHeaders, body: JSON.stringify({ message: "hi", async: true }),
    });
    const { runId } = (await res.json()) as any;
    await app.drain();
    const end = (await store.audit.list({})).find((e) => e.runId === runId && e.kind === "run_end");
    expect(end).toMatchObject({ decision: "error", botId: "x" });
    expect(end!.reason).toContain("***");
    expect(end!.reason).not.toContain("sup3rs3cret");
  });

  it("GET /api/runs lists newest first and filters by bot", async () => {
    await store.runs.start({ id: "a", botId: "x", threadId: "t", initiator: "manual" });
    await store.runs.start({ id: "b", botId: "x", threadId: "t", initiator: "manual" });
    const all = (await (await app.request("/api/runs?limit=1", { headers: auth })).json()) as any[];
    expect(all.map((r) => r.id)).toEqual(["b"]);
    expect(((await (await app.request("/api/runs?botId=nope", { headers: auth })).json()) as any[]).length).toBe(0);
  });
});
