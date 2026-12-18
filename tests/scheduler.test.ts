import { describe, expect, it } from "vitest";
import type { BotRunner, RunInput, RunOutcome } from "../src/bots/runner.ts";
import { assertWebhookUrl } from "../src/scheduler/webhook.ts";
import { Scheduler, type SchedulerDeps } from "../src/scheduler/scheduler.ts";
import type { Store } from "../src/store/port.ts";
import { memStore, testSecretCache } from "./helpers/store.ts";
import { claimKey } from "../src/store/types.ts";
import { sweepInterruptedRuns } from "../src/bots/recovery.ts";

const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);
const MIN = 60_000;

type Call = { botId: string; input: RunInput };
function fakeRunner(outcome: (n: number) => Partial<RunOutcome> | Error = () => ({ status: "ok" })) {
  const calls: Call[] = [];
  const runner = {
    async run(botId: string, input: RunInput): Promise<RunOutcome> {
      calls.push({ botId, input });
      const o = outcome(calls.length);
      if (o instanceof Error) throw o;
      return { runId: `run-${calls.length}`, status: "ok", reply: "done", ...o } as RunOutcome;
    },
  } as unknown as BotRunner;
  return { runner, calls };
}

/** A fresh in-memory store; a test can build several schedulers over it. */
function fresh(): Store {
  return memStore().store;
}
const sched = (store: Store, deps: Omit<SchedulerDeps, "store" | "secretCache"> & Partial<Pick<SchedulerDeps, "secretCache">>) =>
  new Scheduler({ store, secretCache: testSecretCache(), ...deps });

async function setup(over: Partial<{ schedule: unknown; nextRunAt: number | null; toolsAllow: string[]; session: string; delivery: unknown }> = {}) {
  const store = fresh();
  const schedule = over.schedule ?? { kind: "every", everyMs: MIN };
  const a = await store.automations.create({
    botId: "b1", owner: "op", schedule, message: "go", toolsAllow: over.toolsAllow ?? [],
    session: over.session ?? "main", delivery: over.delivery ?? {}, limits: {},
    nextRunAt: over.nextRunAt === undefined ? T0 + MIN : over.nextRunAt,
  });
  return { store, a };
}
const clock = (t: number) => { const c = { t, now: () => c.t }; return c; };

describe("scheduler", () => {
  it("runs a due slot once, even from a second scheduler on the same db (restart)", async () => {
    const { store, a } = await setup();
    const c = clock(T0 + MIN);
    const r1 = fakeRunner();
    await sched(store, { runner: r1.runner, now: c.now }).tick();
    expect(r1.calls).toHaveLength(1);
    expect(r1.calls[0]!.input).toMatchObject({ message: "go", initiator: "scheduled", session: "main" });
    expect(r1.calls[0]!.input.toolsAllow).toBeUndefined(); // R14: [] means no narrowing
    expect((await store.automations.get(a.id))!.nextRunAt).toBe(T0 + 2 * MIN);

    const r2 = fakeRunner();
    await sched(store, { runner: r2.runner, now: c.now }).tick();
    expect(r2.calls).toHaveLength(0);
    expect(await store.automationRuns.list(a.id)).toHaveLength(1);
  });

  it("a lost claim race runs nothing and still advances the slot", async () => {
    const { store, a } = await setup();
    expect(await store.automationRuns.claim(a.id, T0 + MIN)); // another process got there first
    const r = fakeRunner();
    await sched(store, { runner: r.runner, now: () => T0 + MIN }).tick();
    expect(r.calls).toHaveLength(0);
    expect((await store.automations.get(a.id))!.nextRunAt).toBe(T0 + 2 * MIN);
  });

  it("runs only the latest missed slot inside grace and skips the older ones", async () => {
    const { store, a } = await setup();
    const r = fakeRunner();
    await sched(store, { runner: r.runner, now: () => T0 + 5 * MIN }).tick();
    expect(r.calls).toHaveLength(1);
    const runs = await store.automationRuns.list(a.id);
    expect(runs.map((x) => x.scheduledFor)).toEqual([T0 + 5 * MIN]);
    expect((await store.automations.get(a.id))!.nextRunAt).toBe(T0 + 6 * MIN);
    const skips = (await store.audit.list()).filter((e) => e.kind === "automation_skip");
    expect(skips.length).toBeGreaterThan(0);
    expect(skips[0]!.actor).toBe("scheduler");
  });

  it("skips without running a slot older than the grace window", async () => {
    const { store, a } = await setup({ schedule: { kind: "every", everyMs: 60 * MIN }, nextRunAt: T0 });
    const r = fakeRunner();
    await sched(store, { runner: r.runner, now: () => T0 + 20 * MIN }).tick();
    expect(r.calls).toHaveLength(0);
    const got = (await store.automations.get(a.id))!;
    expect(got.lastStatus).toBe("skipped");
    expect(got.nextRunAt).toBe(T0 + 60 * MIN);
    expect(got.consecutiveFailures).toBe(0);
    expect((await store.audit.list()).some((e) => e.kind === "automation_skip" && e.actor === "scheduler")).toBe(true);
  });

  it("two ticks that read the same stale slot skip it once", async () => {
    const { store, a } = await setup({ schedule: { kind: "every", everyMs: 60 * MIN }, nextRunAt: T0 });
    const now = () => T0 + 20 * MIN;
    await Promise.all([sched(store, { runner: fakeRunner().runner, now }).tick(), sched(store, { runner: fakeRunner().runner, now }).tick()]);
    expect((await store.audit.list()).filter((e) => e.kind === "automation_skip" && e.reason === "outside grace window")).toHaveLength(1);
    expect((await store.automations.get(a.id))!.nextRunAt).toBe(T0 + 60 * MIN);
  });

  it("two ticks that read the same due slot run it once and audit the superseded slots once", async () => {
    const { store, a } = await setup();
    const r1 = fakeRunner();
    const r2 = fakeRunner();
    const now = () => T0 + 5 * MIN;
    await Promise.all([sched(store, { runner: r1.runner, now }).tick(), sched(store, { runner: r2.runner, now }).tick()]);
    expect(r1.calls.length + r2.calls.length).toBe(1);
    expect((await store.audit.list()).filter((e) => e.kind === "automation_skip" && e.reason === "superseded by a later slot")).toHaveLength(1);
    expect((await store.automations.get(a.id))!.nextRunAt).toBe(T0 + 6 * MIN);
  });

  it("disables after 5 consecutive failures; ok resets the counter", async () => {
    const { store, a } = await setup({ nextRunAt: T0 });
    const c = clock(T0);
    const r = fakeRunner((n) => (n === 3 ? { status: "ok" } : n === 4 ? new Error("boom") : { status: "error" }));
    const s = sched(store, { runner: r.runner, now: c.now });
    const step = async () => { await s.tick(); c.t += MIN; };
    await step(); await step();
    expect((await store.automations.get(a.id))!.consecutiveFailures).toBe(2);
    await step(); // ok
    expect((await store.automations.get(a.id))!.consecutiveFailures).toBe(0);
    for (let i = 0; i < 4; i++) await step();
    expect((await store.automations.get(a.id))!.enabled).toBe(true);
    expect((await store.automations.get(a.id))!.consecutiveFailures).toBe(4);
    await step();
    const got = (await store.automations.get(a.id))!;
    expect(got.consecutiveFailures).toBe(5);
    expect(got.enabled).toBe(false);
    const before = r.calls.length;
    await step();
    expect(r.calls.length).toBe(before);
  });

  it("waiting_approval is neither a failure nor a success", async () => {
    const { store, a } = await setup({ nextRunAt: T0 });
    const c = clock(T0);
    const r = fakeRunner((n) => (n === 1 ? { status: "error" } : { status: "waiting_approval" }));
    const s = sched(store, { runner: r.runner, now: c.now });
    await s.tick(); c.t += MIN; await s.tick();
    const got = (await store.automations.get(a.id))!;
    expect(got.lastStatus).toBe("waiting_approval");
    expect(got.consecutiveFailures).toBe(1);
  });

  it("a one-shot at runs once and disables itself", async () => {
    const at = new Date(T0 + MIN).toISOString();
    const { store, a } = await setup({ schedule: { kind: "at", at } });
    const r = fakeRunner();
    const c = clock(T0 + MIN);
    const s = sched(store, { runner: r.runner, now: c.now });
    await s.tick(); c.t += 10 * MIN; await s.tick();
    expect(r.calls).toHaveLength(1);
    const got = (await store.automations.get(a.id))!;
    expect(got.nextRunAt).toBeNull();
    expect(got.enabled).toBe(false);
  });

  it("passes a non-empty toolsAllow and the isolated session through", async () => {
    const { store } = await setup({ toolsAllow: ["web.fetch"], session: "isolated" });
    const r = fakeRunner();
    await sched(store, { runner: r.runner, now: () => T0 + MIN }).tick();
    expect(r.calls[0]!.input).toMatchObject({ toolsAllow: ["web.fetch"], session: "isolated" });
  });

  it("caps concurrent runs", async () => {
    const store = fresh();
    for (let i = 0; i < 6; i++) {
      await store.automations.create({ botId: `b${i}`, owner: "op", schedule: { kind: "every", everyMs: MIN }, message: "go", toolsAllow: [], session: "isolated", delivery: {}, limits: {}, nextRunAt: T0 });
    }
    let active = 0, peak = 0;
    const runner = {
      async run(): Promise<RunOutcome> {
        peak = Math.max(peak, ++active);
        await new Promise((res) => setImmediate(res));
        active--;
        return { runId: "r", status: "ok" };
      },
    } as unknown as BotRunner;
    await sched(store, { runner, now: () => T0, maxConcurrent: 2 }).tick();
    expect(peak).toBe(2);
  });

  it("without an injected fetch, delivers to the checked address (no second DNS answer)", async () => {
    const { createServer } = await import("node:http");
    const got: string[] = [];
    const server = createServer((req, res) => {
      let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { got.push(`${req.headers.host} ${b}`); res.end("ok"); });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      // `.invalid` never resolves: only the pinned, checked address can carry this POST.
      const { store, a } = await setup({ delivery: { mode: "webhook", url: `http://hook.invalid:${port}/x` } });
      await sched(store, { runner: fakeRunner().runner, now: () => T0 + MIN,
        webhook: { resolve: async () => ["127.0.0.1"], allowLoopbackForTests: true } }).tick();
      expect(got).toHaveLength(1);
      expect(got[0]).toContain(`hook.invalid:${port}`);
      expect(got[0]).toContain(a.id);
    } finally {
      server.close();
    }
  });

  it("posts the result to a webhook and survives a delivery failure", async () => {
    const { store, a } = await setup({ delivery: { mode: "webhook", url: "https://hooks.example.test/x" } });
    const posts: { url: string; body: unknown }[] = [];
    const r = fakeRunner();
    const c = clock(T0 + MIN);
    const fetchOk = (async (url: string, init: { body: string }) => { posts.push({ url: String(url), body: JSON.parse(init.body) }); return new Response("ok"); }) as unknown as typeof fetch;
    await sched(store, { runner: r.runner, now: c.now, fetch: fetchOk, webhook: { resolve: async () => ["93.184.216.34"] } }).tick();
    expect(posts).toEqual([{ url: "https://hooks.example.test/x", body: { automationId: a.id, runId: "run-1", status: "ok", reply: "done" } }]);
    c.t += MIN;
    const fetchBad = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
    await sched(store, { runner: r.runner, now: c.now, fetch: fetchBad, webhook: { resolve: async () => ["93.184.216.34"] } }).tick();
    expect((await store.automations.get(a.id))!.lastStatus).toBe("ok");
  });

  it("masks the webhook body with the global secrets, not only the bot's", async () => {
    const { store } = await setup({ delivery: { mode: "webhook", url: "https://hooks.example.test/x" } });
    const posts: { reply?: string }[] = [];
    const r = fakeRunner(() => ({ status: "error", reply: "boom near gl0balS3cret" }));
    const f = (async (_url: string, init: { body: string }) => { posts.push(JSON.parse(init.body)); return new Response("ok"); }) as unknown as typeof fetch;
    await sched(store, {
      runner: r.runner, now: () => T0 + MIN, fetch: f, webhook: { resolve: async () => ["93.184.216.34"] },
      secretCache: testSecretCache(["gl0balS3cret"]),
    }).tick();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.reply).toContain("***");
    expect(posts[0]!.reply).not.toContain("gl0balS3cret");
  });

  it("claimKey is the single key format", () => {
    expect(claimKey("a", 120_000)).toBe("a:2");
  });

  it("stop() waits for in-flight runs", async () => {
    const { store } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    let finished = false;
    const runner = { async run() { await gate; finished = true; return { runId: "r", status: "ok" }; } } as unknown as BotRunner;
    const s = sched(store, { runner, now: () => T0 + MIN });
    const tick = s.tick();
    await new Promise((res) => setImmediate(res));
    const stopped = s.stop();
    release();
    await stopped;
    expect(finished).toBe(true);
    await tick;
  });

  it("blocks internal webhook hosts, at delivery time too", async () => {
    const resolve = async (h: string) => ({ "a.test": ["127.0.0.1"], "b.test": ["169.254.169.254"], "c.test": ["10.0.0.1"], "d.test": ["::ffff:7f00:1"], "ok.test": ["93.184.216.34"] }[h] ?? []);
    for (const h of ["a.test", "b.test", "c.test", "d.test"]) await expect(assertWebhookUrl(`https://${h}/x`, { resolve })).rejects.toThrow(/blocked/);
    for (const ip of ["[::1]", "[fd00::1]", "[fe80::1]", "0.0.0.1", "172.16.0.1", "192.168.1.1"]) await expect(assertWebhookUrl(`https://${ip}/x`, { resolve })).rejects.toThrow();
    await expect(assertWebhookUrl("https://ok.test/x", { resolve })).resolves.toBeInstanceOf(URL);

    const { store, a } = await setup({ delivery: { mode: "webhook", url: "https://a.test/x" } });
    let posted = 0;
    const f = (async () => { posted++; return new Response("ok"); }) as unknown as typeof fetch;
    await sched(store, { runner: fakeRunner().runner, now: () => T0 + MIN, fetch: f, webhook: { resolve } }).tick();
    expect(posted).toBe(0);
    expect((await store.audit.list()).some((e) => e.kind === "automation_delivery" && /blocked/.test(e.reason ?? ""))).toBe(true);
    expect((await store.automations.get(a.id))!.lastStatus).toBe("ok");
  });

  it("does not follow redirects", async () => {
    const { store } = await setup({ delivery: { mode: "webhook", url: "https://ok.test/x" } });
    let init: RequestInit | undefined;
    const f = (async (_u: unknown, i: RequestInit) => { init = i; return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } }); }) as unknown as typeof fetch;
    await sched(store, { runner: fakeRunner().runner, now: () => T0 + MIN, fetch: f, webhook: { resolve: async () => ["93.184.216.34"] } }).tick();
    expect(init?.redirect).toBe("manual");
    expect((await store.audit.list()).some((e) => e.kind === "automation_delivery" && /redirect/.test(e.reason ?? ""))).toBe(true);
  });

  it("masks secrets in a thrown error before posting it", async () => {
    const { store, a } = await setup({ delivery: { mode: "webhook", url: "https://ok.test/x" } });
    await store.grants.add("b1", ["host.git:github.com/x/*"], "t");
    await store.secretScopes.add("SCHED_TEST_TOKEN", "host.git:github.com/x/*");
    process.env.SCHED_TEST_TOKEN = "supersecret-value-123";
    try {
      let body = "";
      const f = (async (_u: unknown, i: { body: string }) => { body = i.body; return new Response("ok"); }) as unknown as typeof fetch;
      const r = fakeRunner(() => new Error("clone failed with supersecret-value-123"));
      await sched(store, { runner: r.runner, now: () => T0 + MIN, fetch: f, webhook: { resolve: async () => ["93.184.216.34"] } }).tick();
      expect(body).toContain("clone failed with ***");
      expect(body).not.toContain("supersecret");
      expect((await store.automations.get(a.id))!.lastStatus).toBe("error");
    } finally { delete process.env.SCHED_TEST_TOKEN; }
  });

  it("a poisoned row does not block another automation, and is disabled after repeated failures", async () => {
    const { store, a: good } = await setup();
    const bad = await store.automations.create({ botId: "b2", owner: "op", schedule: { kind: "cron", expr: "not a cron", tz: "UTC" }, message: "x", toolsAllow: [], session: "main", delivery: {}, limits: {}, nextRunAt: T0 });
    const r = fakeRunner();
    const s = sched(store, { runner: r.runner, now: () => T0 + MIN });
    await s.tick();
    expect(r.calls).toHaveLength(1);
    expect((await store.automations.get(good.id))!.lastStatus).toBe("ok");
    expect((await store.automations.get(bad.id))!.consecutiveFailures).toBe(1);
    expect((await store.audit.list()).some((e) => e.kind === "automation_error")).toBe(true);
    for (let i = 0; i < 4; i++) await s.tick();
    expect((await store.automations.get(bad.id))!.enabled).toBe(false);
  });

  it("one run per automation: a due slot while the previous run is in flight is skipped, audited and advanced", async () => {
    const { store, a } = await setup();
    const c = clock(T0 + MIN);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    const runner = { async run() { calls++; await gate; return { runId: `run-${calls}`, status: "ok" } as RunOutcome; } } as unknown as BotRunner;
    const s = sched(store, { runner, now: c.now });
    const first = s.tick(); // not awaited: the run stays in flight
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toBe(1);
    c.t = T0 + 2 * MIN;
    await s.tick();
    expect(calls).toBe(1);
    expect((await store.automations.get(a.id))!.nextRunAt).toBe(T0 + 3 * MIN);
    expect(await store.automationRuns.list(a.id)).toHaveLength(1); // no orphan claim for the busy slot
    const skip = (await store.audit.list()).find((e) => e.kind === "automation_skip");
    expect(skip).toMatchObject({ reason: "busy", args: { automationId: a.id } });
    release();
    await first;
    c.t = T0 + 3 * MIN;
    await s.tick();
    expect(calls).toBe(2);
  });

  it("re-reads the automation before running: disabled or deleted while queued means skipped", async () => {
    const store = fresh();
    const mk = (botId: string) => store.automations.create({
      botId, owner: "op", schedule: { kind: "every", everyMs: MIN }, message: "go", toolsAllow: [], session: "main",
      delivery: {}, limits: {}, nextRunAt: T0 + MIN,
    });
    const all = [await mk("b0"), await mk("b1"), await mk("b2")];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const ran: string[] = [];
    const runner = {
      async run(botId: string) { ran.push(botId); if (ran.length === 1) await gate; return { runId: `r-${botId}`, status: "ok" } as RunOutcome; },
    } as unknown as BotRunner;
    const t = sched(store, { runner, now: () => T0 + MIN, maxConcurrent: 1 }).tick();
    await new Promise((r) => setTimeout(r, 0));
    expect(ran).toHaveLength(1); // the others wait for the single slot with a stale snapshot
    const [toDisable, toDelete] = all.filter((x) => x.botId !== ran[0]) as [typeof all[0], typeof all[0]];
    await store.automations.setEnabled(toDisable.id, false);
    await store.automations.delete(toDelete.id);
    release();
    await t;
    expect(ran).toHaveLength(1);
    expect((await store.automationRuns.list(toDisable.id))[0]!.status).toBe("skipped");
    expect((await store.automationRuns.list(toDelete.id))[0]!.status).toBe("skipped");
    const reasons = (await store.audit.list()).filter((e) => e.kind === "automation_skip").map((e) => e.reason).sort();
    expect(reasons).toEqual(["deleted", "disabled"]);
  });

  it("after the boot sweep, settleOrphans settles automation runs whose bot run already ended", async () => {
    const { store, a } = await setup();
    const run = await store.runs.start({ botId: "b1", threadId: "bot:b1:main", initiator: "scheduled" });
    await store.runs.setStatus(run.id, "waiting_approval"); // its approval was decided, then the process died
    await store.automationRuns.claim(a.id, T0 + MIN);
    await store.atomic.settleAutomationRun(claimKey(a.id, T0 + MIN), "waiting_approval", run.id,
      { automationId: a.id, ok: false, at: T0 + MIN, maxFailures: 3 }, []);
    expect(await sweepInterruptedRuns(store)).toBe(1);
    const s = sched(store, { runner: fakeRunner().runner, now: () => T0 + 2 * MIN });
    expect(await s.settleOrphans()).toBe(1);
    expect((await store.automationRuns.list(a.id))[0]!.status).toBe("error");
    expect((await store.automations.get(a.id))!.consecutiveFailures).toBe(1);
    expect(await s.settleOrphans()).toBe(0);
  });
});

describe("NO_REPLY", () => {
  const send = async (reply: string) => {
    const { store, a } = await setup({ delivery: { mode: "webhook", url: "https://ok.test/x" } });
    const bodies: unknown[] = [];
    const f = (async (_u: unknown, i: { body: string }) => { bodies.push(JSON.parse(i.body)); return new Response("ok"); }) as unknown as typeof fetch;
    await sched(store, { runner: fakeRunner(() => ({ reply })).runner, now: () => T0 + MIN, fetch: f, webhook: { resolve: async () => ["93.184.216.34"] } }).tick();
    const rows = (await store.audit.list()).filter((e) => e.kind === "automation_delivery");
    return { bodies, rows, lastStatus: (await store.automations.get(a.id))!.lastStatus, automationId: a.id };
  };

  it.each(["NO_REPLY", "  NO_REPLY\n"])("suppresses the webhook for %j and records the run as ok", async (reply) => {
    const r = await send(reply);
    expect(r.bodies).toHaveLength(0);
    expect(r.lastStatus).toBe("ok");
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ decision: "suppressed", reason: "NO_REPLY", runId: "run-1", args: { automationId: r.automationId } });
  });

  it("delivers any other reply", async () => {
    const r = await send("NO_REPLY extra text");
    expect(r.bodies).toEqual([expect.objectContaining({ reply: "NO_REPLY extra text" })]);
    expect(r.rows).toHaveLength(0);
  });
});
