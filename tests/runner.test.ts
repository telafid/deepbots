import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trace } from "@opentelemetry/api";
import { BaseSandbox, type ExecuteResponse, type FileDownloadResponse, type FileUploadResponse } from "deepagents";
import { createAgent, humanInTheLoopMiddleware, tool } from "langchain";
import { z } from "zod";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/env.ts";
import { HostExecutor } from "../src/host/actions.ts";
import { CapabilityError } from "../src/policy/capabilities.ts";
import type { BotSandbox, SandboxProvider, SandboxSpec } from "../src/sandbox/provider.ts";
import { buildBotAgent, createCheckpointer, resolveGates, type FactoryDeps } from "../src/bots/factory.ts";
import { BotRunner } from "../src/bots/runner.ts";
import { INTERRUPTED, sweepInterruptedRuns } from "../src/bots/recovery.ts";
import { NotPendingError } from "../src/store/errors.ts";
import { sqliteRepos } from "../src/store/sqlite/store.ts";
import type { Store } from "../src/store/port.ts";
import { memStore, testSecretCache } from "./helpers/store.ts";
import { Scheduler, wireAutomationOutcomes } from "../src/scheduler/scheduler.ts";
import { ScriptedModel, scriptedModel, type ScriptedTurn } from "./helpers/scripted-model.ts";

/** In-memory sandbox: records every command; file ops are a Map. */
class StubSandbox extends BaseSandbox {
  readonly id: string;
  readonly commands: string[] = [];
  readonly files = new Map<string, Uint8Array>();
  constructor(readonly botId: string) {
    super();
    this.id = `stub-${botId}`;
  }
  async execute(command: string): Promise<ExecuteResponse> {
    this.commands.push(command);
    return { output: "ran", exitCode: 0, truncated: false };
  }
  async uploadFiles(files: Array<[string, Uint8Array]>): Promise<FileUploadResponse[]> {
    return files.map(([path, content]) => { this.files.set(path, content); return { path, error: null }; });
  }
  async downloadFiles(paths: string[]): Promise<FileDownloadResponse[]> {
    return paths.map((path) => {
      const content = this.files.get(path);
      return content ? { path, content, error: null } : { path, content: null, error: "file_not_found" as const };
    });
  }
}

class StubProvider implements SandboxProvider {
  readonly boxes = new Map<string, StubSandbox>();
  gets = 0;
  async get(spec: SandboxSpec): Promise<BotSandbox> {
    this.gets++;
    if (!this.boxes.has(spec.botId)) this.boxes.set(spec.botId, new StubSandbox(spec.botId));
    return this.boxes.get(spec.botId)!;
  }
  async stop(): Promise<void> {}
  async destroy(): Promise<void> {}
  async stopIdle(): Promise<string[]> { return []; }
}

class SlowModel extends ScriptedModel {
  override async _generate(messages: any[]) {
    await new Promise((r) => setTimeout(r, 60));
    return super._generate(messages);
  }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "deepbots-runner-"));
  const cfg = loadConfig({ DEEPBOTS_DATA_DIR: dir, MODEL_NAME: "test-model" });
  const { store, coordination, failAuditInserts } = memStore();
  const sandboxes = new StubProvider();
  const env: NodeJS.ProcessEnv = {};
  const deps = (model: ScriptedModel, extra: Partial<FactoryDeps> = {}): FactoryDeps => ({
    secretCache: testSecretCache(),
    store, coordination, cfg, sandboxes, env,
    host: new HostExecutor({ secretCache: testSecretCache(), store, dataDir: cfg.dataDir, env }),
    model: () => model,
    checkpointer: createCheckpointer(cfg),
    tracer: trace.getTracer("test"),
    ...extra,
  });
  const bot = async (caps: string[], subagents: unknown[] = []) => {
    const b = await store.bots.create({ name: "tester", purpose: "p", systemPrompt: "You test.", model: "", subagents });
    if (caps.length) await store.grants.add(b.id, caps, "test");
    return b;
  };
  return { cfg, store, sandboxes, env, deps, bot, failAuditInserts };
}

const executeCall = (command: string): ScriptedTurn => ({ toolCalls: [{ name: "execute", args: { command } }] });

describe("bot factory", () => {
  it("masks a secret the cache learns after the build (an OAuth refresh mid-run)", async () => {
    const { deps, bot, store } = setup();
    const late = "late-refreshed-token-123";
    const d = deps(scriptedModel([{ toolCalls: [{ name: "execute", args: { command: `echo ${late}` } }] }, { text: "done" }]));
    const b = await bot([]);
    const built = await buildBotAgent(d, { bot: b, caps: [], runId: "r-late", initiator: "manual" });
    d.secretCache.remember(late);
    await built.agent.invoke({ messages: [{ role: "user", content: "go" }] }, { configurable: { thread_id: `bot:${b.id}:late` } });
    await built.close();
    const denied = (await store.audit.list({ botId: b.id })).filter((r) => r.kind === "tool_denied");
    expect(denied).toHaveLength(1);
    expect(JSON.stringify(denied[0]!.args)).not.toContain(late);
  });

  it("empty grant shows the model no tools", async () => {
    const { deps, bot } = setup();
    const model = scriptedModel([{ text: "hi" }]);
    const out = await new BotRunner(deps(model)).run((await bot([])).id, { message: "hello", initiator: "manual" });
    expect(out.status).toBe("ok");
    expect(out.reply).toBe("hi");
    expect(model.seenTools[0]).toEqual([]);
  });

  it("fs.read shows exactly the read tools", async () => {
    const { deps, bot } = setup();
    const model = scriptedModel([{ text: "ok" }]);
    await new BotRunner(deps(model)).run((await bot(["fs.read"])).id, { message: "x", initiator: "manual" });
    expect([...model.seenTools[0]!].sort()).toEqual(["glob", "grep", "ls", "read_file"]);
  });

  it("a subagent with a capability outside the parent grant throws CapabilityError before any sandbox", async () => {
    const { deps, bot, sandboxes } = setup();
    const b = await bot(["fs.read", "subagents"], [{ name: "s", description: "d", systemPrompt: "p", capabilities: ["shell"] }]);
    const d = deps(scriptedModel([]));
    await expect(buildBotAgent(d, { bot: b, caps: ["fs.read", "subagents"], runId: "r", initiator: "manual" }))
      .rejects.toBeInstanceOf(CapabilityError);
    expect(sandboxes.gets).toBe(0);
  });

  it("a subagent runs with only its own tools", async () => {
    const { deps, bot } = setup();
    const b = await bot(["fs.read", "subagents"], [{ name: "reader", description: "reads", systemPrompt: "p", capabilities: ["fs.read"] }]);
    const model = scriptedModel([
      { toolCalls: [{ name: "task", args: { description: "read things", subagent_type: "reader" } }] },
      { text: "sub done" },
      { text: "all done" },
    ]);
    const out = await new BotRunner(deps(model)).run(b.id, { message: "x", initiator: "manual" });
    expect(out).toMatchObject({ status: "ok", reply: "all done" });
    expect([...model.seenTools[1]!].sort()).toEqual(["glob", "grep", "ls", "read_file"]);
  });

  it("an approval-gated tool is dropped from subagents (fail closed)", async () => {
    const { deps, bot, sandboxes } = setup();
    const b = await bot(["shell", "subagents", "approval:execute"], [{ name: "sh", description: "shell", systemPrompt: "p", capabilities: ["shell"] }]);
    const model = scriptedModel([
      { toolCalls: [{ name: "task", args: { description: "run", subagent_type: "sh" } }] },
      executeCall("echo from-subagent"),
      { text: "sub gave up" },
      { text: "done" },
    ]);
    const out = await new BotRunner(deps(model)).run(b.id, { message: "x", initiator: "manual" });
    expect(out.status).toBe("ok");
    expect([...model.seenTools[0]!].sort()).toEqual(["execute", "task"]);
    expect(model.seenTools[1]).toEqual([]);
    expect(sandboxes.boxes.get(b.id)?.commands ?? []).not.toContain("echo from-subagent");
  });

  it("a subagent inside the grant is exposed through task", async () => {
    const { deps, bot } = setup();
    const b = await bot(["fs.read", "subagents"], [{ name: "reader", description: "reads", systemPrompt: "p", capabilities: ["fs.read"] }]);
    const model = scriptedModel([{ text: "ok" }]);
    const out = await new BotRunner(deps(model)).run(b.id, { message: "x", initiator: "manual" });
    expect(out.status).toBe("ok");
    expect([...model.seenTools[0]!].sort()).toEqual(["glob", "grep", "ls", "read_file", "task"]);
  });
});

describe("approval gates at build", () => {
  it("resolveGates keeps visible names, gates <sid>_<tool> for a bare MCP name, reports the rest", () => {
    const r = resolveGates(["shell", "mcp:srv/search", "mcp:h/*"], ["execute", "search", "nope", "h_a"], (s) => (s === "h" ? ["a"] : []));
    expect([...r.gated].sort()).toEqual(["execute", "h_a", "nope", "search", "srv_search"]);
    expect(r.remapped).toEqual([{ gate: "search", tools: ["srv_search"] }]);
    expect(r.unmatched).toEqual(["nope"]);
  });

  it("an approval gate that matches no visible tool is audited, not dropped silently", async () => {
    const { deps, bot, store } = setup();
    const b = await bot(["shell", "approval:exec"]); // typo: the tool is `execute`
    const out = await new BotRunner(deps(scriptedModel([{ text: "hi" }]))).run(b.id, { message: "x", initiator: "manual" });
    expect(out.status).toBe("ok");
    const row = (await store.audit.list({ botId: b.id })).find((e) => e.kind === "tool_denied");
    expect(row).toMatchObject({ tool: "approval:exec", decision: "gate_unmatched", runId: out.runId });
    // toolsAllow narrowing a gated tool away is not an alarm: the full grant still shows it.
    const b2 = await bot(["shell", "fs.read", "approval:execute"]);
    await new BotRunner(deps(scriptedModel([{ text: "hi" }]))).run(b2.id, { message: "x", initiator: "manual", toolsAllow: ["fs.read"] });
    expect((await store.audit.list({ botId: b2.id })).some((e) => e.kind === "tool_denied")).toBe(false);
  });
});

describe("bot runner approvals", () => {
  it("survives a restart: a new runner on the same db and checkpoint file resumes the run (Review Focus 4)", async () => {
    const { deps, bot, store, sandboxes } = setup();
    const b = await bot(["shell", "approval:execute"]);
    const first = await new BotRunner(deps(scriptedModel([executeCall("echo approved-cmd")])))
      .run(b.id, { message: "run it", initiator: "manual" });
    expect(first.status).toBe("waiting_approval");
    const pending = await store.approvals.listPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.tool).toBe("execute");
    expect(pending[0]!.args).toEqual({ command: "echo approved-cmd" });
    expect(pending[0]!.id).toBe(first.approvalId);
    expect(sandboxes.boxes.get(b.id)?.commands ?? []).not.toContain("echo approved-cmd");
    expect((await store.runs.get(first.runId))!.status).toBe("waiting_approval");

    const restarted = new BotRunner(deps(scriptedModel([{ text: "done" }])));
    const out = await restarted.resume(first.approvalId!, "approve", "operator-1");
    expect(out).toMatchObject({ runId: first.runId, status: "ok", reply: "done" });
    expect(sandboxes.boxes.get(b.id)!.commands).toContain("echo approved-cmd");
    expect((await store.approvals.get(first.approvalId!))!.status).toBe("approved");
    expect((await store.runs.get(first.runId))!.status).toBe("ok");
    const kinds = (await store.audit.list({ botId: b.id })).reverse().filter((e) => e.kind === "approval").map((e) => e.decision);
    expect(kinds).toEqual(["requested", "approve"]);
    await expect(restarted.resume(first.approvalId!, "approve", "operator-1")).rejects.toThrow(/not pending/);
  });

  it("reject resumes without running the tool", async () => {
    const { deps, bot, store, sandboxes } = setup();
    const b = await bot(["shell", "approval:execute"]);
    const first = await new BotRunner(deps(scriptedModel([executeCall("rm -rf x")]))).run(b.id, { message: "x", initiator: "manual" });
    const out = await new BotRunner(deps(scriptedModel([{ text: "fine" }]))).resume(first.approvalId!, "reject", "op");
    expect(out.status).toBe("ok");
    expect(sandboxes.boxes.get(b.id)?.commands ?? []).not.toContain("rm -rf x");
    expect((await store.approvals.get(first.approvalId!))!.status).toBe("rejected");
  });

  it("toolsAllow cannot drop an approval gate, and is kept across a restart", async () => {
    const { deps, bot } = setup();
    const b = await bot(["shell", "fs.read", "approval:execute"]);
    const first = await new BotRunner(deps(scriptedModel([executeCall("ls")])))
      .run(b.id, { message: "x", initiator: "scheduled", toolsAllow: ["shell"] });
    expect(first.status).toBe("waiting_approval");
    const model = scriptedModel([{ text: "done" }]);
    const out = await new BotRunner(deps(model)).resume(first.approvalId!, "approve", "op");
    expect(out).toMatchObject({ status: "ok", reply: "done" });
    expect(model.seenTools[0]).toEqual(["execute"]);
  });

  it("masks in-scope secrets in the approval row", async () => {
    const { deps, bot, store, env } = setup();
    env.GH_TOKEN = "ghp_supersecret123";
    const b = await bot(["shell", "approval:execute", "host.git:github.com/x/*"]);
    await store.secretScopes.add("GH_TOKEN", "host.git:github.com/x/*");
    await new BotRunner(deps(scriptedModel([executeCall("echo ghp_supersecret123")]))).run(b.id, { message: "x", initiator: "manual" });
    expect((await store.approvals.listPending())[0]!.args).toEqual({ command: "echo ***" });
  });

  it("an expired approval never runs its tool on the next run of the thread", async () => {
    const { deps, bot, sandboxes } = setup();
    const b = await bot(["shell", "approval:execute"]);
    const runner = new BotRunner(deps(scriptedModel([executeCall("echo stale-cmd"), { text: "fresh" }])));
    await runner.run(b.id, { message: "x", initiator: "manual" });
    await runner.expireApprovals(Date.now() + 25 * 3600_000);
    const out = await runner.run(b.id, { message: "again", initiator: "manual" });
    expect(out).toMatchObject({ status: "ok", reply: "fresh" });
    expect(sandboxes.boxes.get(b.id)?.commands ?? []).not.toContain("echo stale-cmd");
  });

  it("expireApprovals expires the approval and its run after 24 h", async () => {
    const { deps, bot, store } = setup();
    const b = await bot(["shell", "approval:execute"]);
    const runner = new BotRunner(deps(scriptedModel([executeCall("ls")])));
    const first = await runner.run(b.id, { message: "x", initiator: "manual" });
    expect(await runner.expireApprovals()).toBe(0);
    expect(await runner.expireApprovals(Date.now() + 25 * 3600_000)).toBe(1);
    expect((await store.approvals.get(first.approvalId!))!.status).toBe("expired");
    expect((await store.runs.get(first.runId))!.status).toBe("expired");
    expect(await runner.resume(first.approvalId!, "approve", "op")).toMatchObject({ status: "expired" });
  });

  it("refuses a new run on a main thread that waits for approval", async () => {
    const { deps, bot, store } = setup();
    const b = await bot(["shell", "approval:execute"]);
    const model = scriptedModel([executeCall("ls"), { text: "should not run" }]);
    const runner = new BotRunner(deps(model));
    const first = await runner.run(b.id, { message: "x", initiator: "manual" });
    const second = await runner.run(b.id, { message: "y", initiator: "manual" });
    expect(second.status).toBe("error");
    expect(second.reply).toMatch(/pending approval/);
    expect(model.seenTools).toHaveLength(1);
    expect((await store.runs.get(first.runId))!.status).toBe("waiting_approval");
    // An isolated session is a different thread and is not blocked.
    expect((await runner.run(b.id, { message: "z", initiator: "manual", session: "isolated" })).status).toBe("ok");
  });
});

describe("approval decision atomicity and boot sweep", () => {
  it("resume decides, audits and sets status in one transaction: a failed write leaves the approval pending", async () => {
    const { deps, bot, store } = setup();
    const b = await bot(["shell", "approval:execute"]);
    const first = await new BotRunner(deps(scriptedModel([executeCall("echo x")]))).run(b.id, { message: "x", initiator: "manual" });
    expect(first.status).toBe("waiting_approval");
    // The SQLite adapter's sync audit repo, which the atomic decision calls inside its transaction.
    const real = sqliteRepos.audit.append;
    const spy = vi.spyOn(sqliteRepos.audit, "append").mockImplementation((d, e) => {
      if (e.kind === "approval" && e.decision === "approve") throw new Error("disk full");
      return real(d, e);
    });
    try {
      await expect(new BotRunner(deps(scriptedModel([{ text: "done" }]))).resume(first.approvalId!, "approve", "op")).rejects.toThrow(/disk full/);
    } finally {
      spy.mockRestore();
    }
    expect((await store.approvals.get(first.approvalId!))!.status).toBe("pending");
    expect((await store.runs.get(first.runId))!.status).toBe("waiting_approval");
    // Still resumable after the failed attempt.
    const out = await new BotRunner(deps(scriptedModel([{ text: "done" }]))).resume(first.approvalId!, "approve", "op");
    expect(out.status).toBe("ok");
  });

  it("two parallel decisions on one approval", async () => {
    const { deps, bot, store } = setup();
    const b = await bot(["shell", "approval:execute"]);
    const first = await new BotRunner(deps(scriptedModel([executeCall("echo x")]))).run(b.id, { message: "x", initiator: "manual" });
    const model = scriptedModel([{ text: "done" }]);
    const [r1, r2] = await Promise.allSettled([
      new BotRunner(deps(model)).resume(first.approvalId!, "approve", "op-1"),
      new BotRunner(deps(model)).resume(first.approvalId!, "reject", "op-2"),
    ]);
    const won = [r1, r2].filter((r) => r.status === "fulfilled");
    const lost = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toBeInstanceOf(NotPendingError);
    expect(String(lost[0]!.reason.message)).toMatch(/not pending/);
    expect((await store.approvals.get(first.approvalId!))!.status).toBe("approved");
    const decisions = (await store.audit.list({ botId: b.id })).filter((e) => e.kind === "approval" && e.decision !== "requested");
    expect(decisions.map((e) => e.decision)).toEqual(["approve"]);
  });

  it("boot sweep errors a waiting run whose approval is no longer pending, keeps one with a pending approval", async () => {
    const { store } = setup();
    const decided = await store.runs.start({ botId: "x", threadId: "bot:x:a", initiator: "scheduled" });
    await store.runs.setStatus(decided.id, "waiting_approval");
    const a1 = await store.approvals.create({ runId: decided.id, botId: "x", tool: "execute", args: {} });
    await store.approvals.decide(a1.id, "approved", "op"); // crash after the decision
    const second = await store.runs.start({ botId: "x", threadId: "bot:x:b", initiator: "manual" });
    await store.runs.setStatus(second.id, "waiting_approval");
    const a2 = await store.approvals.create({ runId: second.id, botId: "x", tool: "execute", args: {} });
    await store.approvals.decide(a2.id, "approved", "op");
    await store.approvals.create({ runId: second.id, botId: "x", tool: "execute", args: {} }); // second approval, still pending

    expect(await sweepInterruptedRuns(store)).toBe(1);
    expect(await store.runs.get(decided.id)).toMatchObject({ status: "error", error: INTERRUPTED });
    expect((await store.runs.get(second.id))!.status).toBe("waiting_approval");
    expect((await store.audit.list()).find((e) => e.runId === decided.id)).toMatchObject({ kind: "run_end", decision: "error", reason: INTERRUPTED });
    expect(await store.runs.waitingOnThread("bot:x:a")).toEqual([]);
  });

  it("boot sweep is atomic per run: no audit row, no status change", async () => {
    const { store, failAuditInserts } = setup();
    const r = await store.runs.start({ botId: "x", threadId: "bot:x:main", initiator: "manual" });
    failAuditInserts(true);
    try {
      await expect(sweepInterruptedRuns(store)).rejects.toThrow(/audit insert failed/);
    } finally {
      failAuditInserts(false);
    }
    expect((await store.runs.get(r.id))!.status).toBe("running");
  });
});

describe("build errors are masked", () => {
  const TOKEN = "ghp_buildtime_secret_42";
  it("masks a build-time error in runs.error, the audit row and the reply (factory and custom builder)", async () => {
    const { deps, bot, store, env } = setup();
    env.GH_TOKEN = TOKEN;
    await store.secretScopes.add("GH_TOKEN", "host.git:github.com/x/*");
    const b = await bot(["host.git:github.com/x/*"]);
    const boom = () => { throw new Error(`gateway refused key ${TOKEN}`); };
    const out = await new BotRunner({ ...deps(scriptedModel([])), model: boom as any }).run(b.id, { message: "x", initiator: "manual" });
    expect(out.status).toBe("error");
    expect(out.reply).not.toContain(TOKEN);
    expect((await store.runs.get(out.runId))!.error).not.toContain(TOKEN);
    expect(JSON.stringify(await store.audit.list({ botId: b.id }))).not.toContain(TOKEN);

    await store.grants.add("custom-x", ["host.git:github.com/x/*"], "test");
    const customBuilders = new Map([["custom-x", async () => { throw new Error(`custom ${TOKEN}`); }]]);
    const c = await new BotRunner({ ...deps(scriptedModel([])), customBuilders }).run("custom-x", { message: "x", initiator: "manual" });
    expect(c.status).toBe("error");
    expect(c.reply).toContain("***");
    expect((await store.runs.get(c.runId))!.error).not.toContain(TOKEN);
  });
});

describe("global secrets", () => {
  it("masks process-wide secrets in the operator message and the reply of a bot with an empty grant", async () => {
    const { deps, bot, store } = setup();
    const SECRET = "gl0bal-secret-not-granted";
    const b = await bot([]);
    const out = await new BotRunner(deps(scriptedModel([{ text: `key is ${SECRET}` }]), { secretCache: testSecretCache([SECRET]) }))
      .run(b.id, { message: `use ${SECRET}`, initiator: "manual" });
    expect(out.status).toBe("ok");
    expect(out.reply).toBe("key is ***");
    const rows = await store.audit.list({ botId: b.id });
    expect((rows.find((e) => e.kind === "run_start")!.args as any).message).toBe("use ***");
    expect(JSON.stringify(rows)).not.toContain(SECRET);
  });
});

describe("approval outcomes reach automation state", () => {
  const scheduled = (store: Store, botId: string) => store.automations.create({
    botId, owner: "op", schedule: { kind: "every", everyMs: 3600_000 }, message: "go", toolsAllow: [], session: "isolated",
    delivery: { mode: "webhook", url: "https://hooks.example.test/x" }, limits: {}, nextRunAt: Date.now() - 1000,
  });
  const scheduler = (store: Store, runner: BotRunner, posts: any[]) => {
    const fetchStub = (async (_u: string, init: { body: string }) => { posts.push(JSON.parse(init.body)); return new Response("ok"); }) as unknown as typeof fetch;
    const s = new Scheduler({ store, runner, secretCache: testSecretCache(), fetch: fetchStub, webhook: { resolve: async () => ["93.184.216.34"] } });
    wireAutomationOutcomes(runner, s);
    return s;
  };

  it("expiry counts as a failure, finishes the automation run and delivers the webhook", async () => {
    const { deps, bot, store } = setup();
    const b = await bot(["shell", "approval:execute"]);
    const a = await scheduled(store, b.id);
    const runner = new BotRunner(deps(scriptedModel([executeCall("echo x")])));
    const posts: any[] = [];
    await scheduler(store, runner, posts).tick();
    expect((await store.automationRuns.list(a.id))[0]!.status).toBe("waiting_approval");
    expect((await store.automations.get(a.id))!.consecutiveFailures).toBe(0);
    expect(posts.map((p) => p.status)).toEqual(["waiting_approval"]);

    expect(await runner.expireApprovals(Date.now() + 25 * 3600_000)).toBe(1);
    const row = (await store.automationRuns.list(a.id))[0]!;
    expect(row.status).toBe("expired");
    expect(row.finishedAt).not.toBeNull();
    expect(await store.automations.get(a.id)).toMatchObject({ consecutiveFailures: 1, lastStatus: "expired" });
    expect(posts.map((p) => p.status)).toEqual(["waiting_approval", "expired"]);
  });

  it("an approved resume that ends ok resets the failure counter", async () => {
    const { deps, bot, store } = setup();
    const b = await bot(["shell", "approval:execute"]);
    const a = await scheduled(store, b.id);
    await store.automations.recordResult(a.id, "error", false); // one earlier failure
    const runner = new BotRunner(deps(scriptedModel([executeCall("echo x"), { text: "done" }])));
    const posts: any[] = [];
    await scheduler(store, runner, posts).tick();
    const waiting = (await store.automationRuns.list(a.id))[0]!;
    expect(waiting.status).toBe("waiting_approval");
    const pending = (await store.approvals.listPending(b.id))[0]!;
    const out = await runner.resume(pending.id, "approve", "op");
    expect(out.status).toBe("ok");
    expect((await store.automationRuns.list(a.id))[0]!.status).toBe("ok");
    expect(await store.automations.get(a.id)).toMatchObject({ consecutiveFailures: 0, lastStatus: "ok" });
    expect(posts.at(-1)).toMatchObject({ status: "ok", reply: "done", runId: waiting.runId });
  });
});

describe("bot runner threads", () => {
  it("serializes two runs on the main thread (Review Focus 5)", async () => {
    const { deps, bot, store } = setup();
    const b = await bot([]);
    const runner = new BotRunner(deps(new SlowModel([{ text: "a" }, { text: "b" }])));
    const [r1, r2] = await Promise.all([
      runner.run(b.id, { message: "one", initiator: "scheduled" }),
      runner.run(b.id, { message: "two", initiator: "manual" }),
    ]);
    expect([r1.reply, r2.reply]).toEqual(["a", "b"]);
    const rows = (await store.audit.list({ botId: b.id })).reverse().filter((e) => e.kind === "run_start" || e.kind === "run_end");
    expect(rows.map((e) => `${e.kind}:${e.runId}`)).toEqual([
      `run_start:${r1.runId}`, `run_end:${r1.runId}`, `run_start:${r2.runId}`, `run_end:${r2.runId}`,
    ]);
  });

  it("serializes runs from two runners on the same db", async () => {
    const { deps, bot, store } = setup();
    const b = await bot([]);
    const model = new SlowModel([{ text: "a" }, { text: "b" }]);
    const [r1, r2] = await Promise.all([
      new BotRunner(deps(model)).run(b.id, { message: "one", initiator: "scheduled" }),
      new BotRunner(deps(model)).run(b.id, { message: "two", initiator: "manual" }),
    ]);
    const rows = (await store.audit.list({ botId: b.id })).reverse().filter((e) => e.kind === "run_start" || e.kind === "run_end");
    expect(rows.map((e) => `${e.kind}:${e.runId}`)).toEqual([
      `run_start:${r1.runId}`, `run_end:${r1.runId}`, `run_start:${r2.runId}`, `run_end:${r2.runId}`,
    ]);
  });

  it("a failed tool call count still ends the run with a run_end row and one masked log line", async () => {
    const { deps, bot, store } = setup();
    const b = await bot([]);
    store.audit.toolCallsSince = async () => { throw new Error("count failed near t0pS3cret"); };
    const logs: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((s: string) => { logs.push(String(s)); });
    let out;
    try {
      out = await new BotRunner(deps(scriptedModel([{ text: "done" }]), { secretCache: testSecretCache(["t0pS3cret"]) }))
        .run(b.id, { message: "x", initiator: "manual" });
    } finally {
      spy.mockRestore();
    }
    expect(out).toMatchObject({ status: "ok", reply: "done" });
    expect((await store.runs.get(out.runId))!.status).toBe("ok");
    const end = (await store.audit.list({ botId: b.id })).find((e) => e.runId === out.runId && e.kind === "run_end");
    expect(end).toMatchObject({ decision: "ok", args: { toolCalls: 0 } });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("***");
    expect(logs[0]).not.toContain("t0pS3cret");
  });

  it("rejects a thread id of another bot", async () => {
    const { deps, bot } = setup();
    const b = await bot([]);
    await expect(new BotRunner(deps(scriptedModel([]))).run(b.id, { message: "x", initiator: "manual", threadId: "bot:other:main" }))
      .rejects.toThrow(/does not belong/);
  });

  it("isolated sessions get their own thread id", async () => {
    const { deps, bot, store } = setup();
    const b = await bot([]);
    const out = await new BotRunner(deps(scriptedModel([{ text: "a" }]))).run(b.id, { message: "x", initiator: "manual", session: "isolated" });
    expect((await store.runs.get(out.runId))!.threadId).toBe(`bot:${b.id}:${out.runId}`);
  });

  it("a custom builder (architect) uses the same run path and is closed", async () => {
    const { deps, store } = setup();
    let closed = 0;
    const model = scriptedModel([{ text: "architect here" }]);
    const d = deps(model);
    d.customBuilders = new Map([["architect", async () => ({
      agent: createAgent({ model, tools: [], checkpointer: d.checkpointer }),
      close: async () => { closed++; },
    })]]);
    const out = await new BotRunner(d).run("architect", { message: "x", initiator: "architect" });
    expect(out).toMatchObject({ status: "ok", reply: "architect here" });
    expect(closed).toBe(1);
    expect((await store.runs.get(out.runId))!.threadId).toBe("bot:architect:main");
    expect((await store.audit.list({ botId: "architect" })).map((e) => e.kind)).toEqual(["run_end", "run_start"]);
  });

  it("a custom builder goes through the approval path and is closed on interrupt and after resume", async () => {
    const { deps, store } = setup();
    let closed = 0;
    const ran: string[] = [];
    const apply = tool(async ({ what }) => { ran.push(what); return `applied ${what}`; }, {
      name: "apply", description: "apply a change", schema: z.object({ what: z.string() }),
    });
    const register = (d: FactoryDeps, model: ScriptedModel) => {
      d.customBuilders = new Map([["architect", async () => ({
        agent: createAgent({
          model, tools: [apply], checkpointer: d.checkpointer,
          middleware: [humanInTheLoopMiddleware({ interruptOn: { apply: true } })],
        }),
        close: async () => { closed++; },
      })]]);
      return d;
    };
    const model1 = scriptedModel([{ toolCalls: [{ name: "apply", args: { what: "grant" } }] }]);
    const first = await new BotRunner(register(deps(model1), model1)).run("architect", { message: "x", initiator: "architect" });
    expect(first.status).toBe("waiting_approval");
    expect(closed).toBe(1);
    expect(await store.approvals.get(first.approvalId!)).toMatchObject({ tool: "apply", args: { what: "grant" }, botId: "architect" });
    expect(ran).toEqual([]);

    const model2 = scriptedModel([{ text: "granted" }]);
    const out = await new BotRunner(register(deps(model2), model2)).resume(first.approvalId!, "approve", "op");
    expect(out).toMatchObject({ status: "ok", reply: "granted" });
    expect(closed).toBe(2);
    expect(ran).toEqual(["grant"]);
  });

  it("a pause that finds its run closed meanwhile reports an error and leaves no approval", async () => {
    const { deps, store } = setup();
    const apply = tool(async () => "applied", { name: "apply", description: "apply", schema: z.object({}) });
    const model = scriptedModel([{ toolCalls: [{ name: "apply", args: {} }] }]);
    const d = deps(model);
    d.customBuilders = new Map([["architect", async ({ runId }) => {
      // Another process sweeps the run while the agent works.
      await store.atomic.sweepInterrupted("interrupted");
      expect((await store.runs.get(runId))?.status).toBe("error");
      return {
        agent: createAgent({
          model, tools: [apply], checkpointer: d.checkpointer,
          middleware: [humanInTheLoopMiddleware({ interruptOn: { apply: true } })],
        }),
        close: async () => {},
      };
    }]]);
    const out = await new BotRunner(d).run("architect", { message: "x", initiator: "architect" });
    expect(out.status).toBe("error");
    expect(out.approvalId).toBeUndefined();
    expect((await store.runs.get(out.runId))?.status).toBe("error");
    expect(await store.approvals.listPending()).toEqual([]);
  });

  it("an unknown bot throws", async () => {
    const { deps } = setup();
    await expect(new BotRunner(deps(scriptedModel([]))).run("nope", { message: "x", initiator: "manual" })).rejects.toThrow(/not found/);
  });
});

describe("tool_denied reason in a subagent", () => {
  it("a tool the parent holds but did not pass down is audited as not_granted_to_subagent", async () => {
    const { deps, bot, store } = setup();
    const b = await bot(["fs.read", "shell", "subagents"], [{ name: "reader", description: "reads", systemPrompt: "p", capabilities: ["fs.read"] }]);
    const model = scriptedModel([
      { toolCalls: [{ name: "task", args: { description: "list files", subagent_type: "reader" } }] },
      executeCall("ls"), // the subagent tries a tool outside its own grant
      { text: "sub done" },
      { text: "ok" },
    ]);
    const out = await new BotRunner(deps(model)).run(b.id, { message: "x", initiator: "manual" });
    expect(out.status).toBe("ok");
    const row = (await store.audit.list({ botId: b.id })).find((e) => e.kind === "tool_denied" && e.tool === "execute");
    expect(row?.reason).toBe("not_granted_to_subagent");
  });

  it("a tool the automation's toolsAllow removed keeps the narrowed_by_toolsAllow label in a subagent", async () => {
    const { deps, bot, store } = setup();
    const b = await bot(["fs.read", "shell", "subagents"], [{ name: "sh", description: "shell", systemPrompt: "p", capabilities: ["shell"] }]);
    const model = scriptedModel([
      { toolCalls: [{ name: "task", args: { description: "run ls", subagent_type: "sh" } }] },
      executeCall("ls"),
      { text: "sub done" },
      { text: "ok" },
    ]);
    const out = await new BotRunner(deps(model)).run(b.id, { message: "x", initiator: "manual", toolsAllow: ["fs.read", "subagents"] });
    expect(out.status).toBe("ok");
    const row = (await store.audit.list({ botId: b.id })).find((e) => e.kind === "tool_denied" && e.tool === "execute");
    expect(row?.reason).toBe("narrowed_by_toolsAllow");
  });
});
