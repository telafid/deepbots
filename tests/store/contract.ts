import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NotPendingError, SkillConflictError } from "../../src/store/errors.ts";
import { parseFeedCursor, type AuditDraft, type Store } from "../../src/store/port.ts";
import { claimKey, type Approval, type AuditEntry, type Run } from "../../src/store/types.ts";

export type StoreHarness = {
  store: Store;
  /** Makes every audit insert fail until switched off. */
  failAuditInserts(on: boolean): Promise<void>;
  /** Tries to UPDATE, DELETE and TRUNCATE audit; returns each error message. */
  tryMutateAudit(): Promise<string[]>;
  /**
   * Inserts a pending skill directly, bypassing propose's name check: the only way to reach the
   * clash that the active-name unique index decides at approval.
   */
  insertPendingSkill(botId: string, name: string): Promise<string>;
  /**
   * A writer on its own connection that appends audit rows inside an open transaction, or
   * undefined when the adapter writes in series (SQLite): there a commit order is the seq order.
   */
  openAuditWriter?(): Promise<{ append(e: AuditEntry): Promise<void>; commit(): Promise<void> }>;
  close(): Promise<void>;
};

const entry = {
  botId: null,
  runId: null,
  actor: "operator" as const,
  initiator: "manual" as const,
  kind: "grant" as const,
};


/** An audit draft with neutral defaults. */
const d = (e: Partial<AuditDraft> & Pick<AuditDraft, "kind">): AuditDraft => ({
  botId: "b1", runId: null, actor: "operator", initiator: "manual", ...e,
});

/**
 * Reads the feed from `after` until it holds at least `n` rows, for up to 5 s: any write elsewhere
 * in the cluster holds the Postgres horizon back for a moment.
 */
const feedUntil = async (store: Store, after: string, n: number) => {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const page = await store.audit.feed(after, 1_000);
    if (page.entries.length >= n || Date.now() > deadline) return page.entries;
    await new Promise((r) => setTimeout(r, 50));
  }
};

const auditRows = async (store: Store, f: (e: AuditEntry) => boolean = () => true): Promise<AuditEntry[]> =>
  (await store.audit.list({ limit: 10_000 })).filter(f);

/** A run started through the atomic op. */
const started = async (store: Store, botId = "b1"): Promise<Run> => {
  const id = randomUUID();
  return store.atomic.startRun(
    { id, botId, threadId: `bot:${botId}:main`, initiator: "manual" },
    d({ kind: "run_start", botId, runId: id, args: { message: "hi" } }),
  );
};

/** A run paused on a pending approval. */
const paused = async (store: Store): Promise<{ run: Run; approval: Approval }> => {
  const run = await started(store);
  const approval = await store.atomic.pauseForApproval(run.id, { botId: run.botId, tool: "host.exec", args: { cmd: "ls" } }, {
    requested: d({ kind: "approval", runId: run.id, tool: "host.exec", args: { cmd: "ls" }, decision: "requested" }),
    runEnd: d({ kind: "run_end", runId: run.id, decision: "waiting_approval" }),
  });
  if (!approval) throw new Error("the pause of a running run lost");
  return { run, approval };
};

const expiryAudit = (a: Approval, run: Run | undefined): AuditDraft[] => [
  d({ kind: "approval", botId: a.botId, runId: a.runId, tool: a.tool, decision: "expired", reason: "approval expired",
    initiator: (run?.initiator ?? "manual") as AuditDraft["initiator"] }),
  d({ kind: "run_end", botId: a.botId, runId: a.runId, decision: "expired",
    initiator: (run?.initiator ?? "manual") as AuditDraft["initiator"] }),
];

const decisionAudit = (runId: string) => ({
  decision: d({ kind: "approval", runId, tool: "host.exec", decision: "approve", reason: "by op" }),
  runStart: d({ kind: "run_start", runId, args: { resume: true } }),
});

const future = () => new Date(Date.now() + 60_000).toISOString();

const T = 1_700_000_040_000;
const newAutomation = (store: Store, schedule: unknown = { kind: "every", everyMs: 60_000 }) =>
  store.automations.create({
    botId: "b1", owner: "op", schedule, message: "m", toolsAllow: [], session: "main",
    delivery: {}, limits: {}, nextRunAt: T,
  });

const settleResult = (automationId: string, ok: boolean, maxFailures: number | null = 3) =>
  ({ automationId, ok, at: T, maxFailures });

/** Contract every store adapter must satisfy. Cases use the port and the harness only. */
export function defineStoreContract(name: string, make: () => Promise<StoreHarness>): void {
  describe(name, () => {
    const open: StoreHarness[] = [];
    const harness = async () => {
      const h = await make();
      open.push(h);
      return h;
    };
    afterEach(async () => {
      await Promise.all(open.splice(0).map((h) => h.close()));
    });

    it("audit is append-only", async () => {
      const { store, tryMutateAudit } = await harness();
      const seq = await store.audit.append({ ...entry, ts: new Date().toISOString(), args: { a: 1 } });
      expect(seq).toBe(1);
      expect((await store.audit.list({}))[0]?.args).toEqual({ a: 1 });
      const errors = await tryMutateAudit();
      expect(errors).toHaveLength(3);
      for (const m of errors) expect(m).toContain("append-only");
    });

    it("toolCallsSince counts the run's tool_call rows written after runMark", async () => {
      const { store } = await harness();
      const row = (runId: string, kind: AuditEntry["kind"]) =>
        store.audit.append({ ...entry, runId, kind, tool: "t", ts: new Date().toISOString() });
      await row("r1", "tool_call"); // before the mark
      const mark = await store.audit.runMark();
      expect(typeof mark).toBe("string");
      expect(await store.audit.toolCallsSince("r1", mark)).toBe(0);
      await row("r1", "tool_call");
      await row("r1", "tool_call");
      await row("r1", "tool_result");
      await row("r2", "tool_call");
      expect(await store.audit.toolCallsSince("r1", mark)).toBe(2);
      expect(await store.audit.toolCallsSince("r2", mark)).toBe(1);
      expect(await store.audit.toolCallsSince("r3", mark)).toBe(0);
    });

    it("runMark on an empty log marks the start", async () => {
      const { store } = await harness();
      const mark = await store.audit.runMark();
      await store.audit.append({ ...entry, runId: "r1", kind: "tool_call", ts: new Date().toISOString() });
      expect(await store.audit.toolCallsSince("r1", mark)).toBe(1);
    });

    it("claims one slot per automation per minute", async () => {
      const { store } = await harness();
      const t = 1_700_000_000_000;
      expect(await store.automationRuns.claim("a1", t)).toBe(true);
      expect(await store.automationRuns.claim("a1", t + 30_000)).toBe(false);
      expect(await store.automationRuns.claim("a1", t + 60_000)).toBe(true);
    });

    it("grants add and remove are idempotent", async () => {
      const { store } = await harness();
      const bot = await store.bots.create({ name: "b", purpose: "p", systemPrompt: "s", model: "m" });
      await store.grants.add(bot.id, ["z.tool", "a.tool"], "operator");
      await store.grants.add(bot.id, ["a.tool"], "operator");
      expect(await store.grants.list(bot.id)).toEqual(["a.tool", "z.tool"]);
      await store.grants.remove(bot.id, ["z.tool"]);
      await store.grants.remove(bot.id, ["z.tool"]);
      expect(await store.grants.list(bot.id)).toEqual(["a.tool"]);
    });

    it("global deny is listed", async () => {
      const { store } = await harness();
      await store.globalPolicy.add("host.exec");
      expect(await store.globalPolicy.denies()).toEqual(["host.exec"]);
      await store.globalPolicy.remove("host.exec");
      expect(await store.globalPolicy.denies()).toEqual([]);
    });

    it("runs list newest first", async () => {
      const { store } = await harness();
      const bot = await store.bots.create({ name: "b", purpose: "p", systemPrompt: "s", model: "m" });
      const ids: string[] = [];
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_700_000_000_000); // same millisecond for every start
      try {
        for (let i = 0; i < 3; i += 1) {
          ids.push((await store.runs.start({ botId: bot.id, threadId: `t${i}`, initiator: "manual" })).id);
        }
      } finally {
        vi.useRealTimers();
      }
      expect((await store.runs.list({ botId: bot.id })).map((r) => r.id)).toEqual([...ids].reverse());
    });
    // ---- atomic operations: effect and audit together ----

    it("startRun writes the running run and its run_start row", async () => {
      const { store } = await harness();
      const run = await started(store);
      expect(run.status).toBe("running");
      expect((await store.runs.get(run.id))?.status).toBe("running");
      const rows = await auditRows(store, (e) => e.runId === run.id);
      expect(rows.map((e) => e.kind)).toEqual(["run_start"]);
      expect(rows[0]?.ts).toBeTruthy();
    });

    it("finishRun closes an open run once", async () => {
      const { store } = await harness();
      const run = await started(store);
      const end = d({ kind: "run_end", runId: run.id, decision: "error", reason: "boom" });
      expect(await store.atomic.finishRun(run.id, "error", "boom", end)).toBe(true);
      const after = await store.runs.get(run.id);
      expect(after?.status).toBe("error");
      expect(after?.error).toBe("boom");
      expect(after?.finishedAt).toBeTruthy();
      expect(await store.atomic.finishRun(run.id, "ok", null, { ...end, decision: "ok" })).toBe(false);
      expect(await store.atomic.finishRun("missing", "ok", null, end)).toBe(false);
      expect(await auditRows(store, (e) => e.kind === "run_end")).toHaveLength(1);
    });

    it("pauseForApproval creates the pending approval, both rows and the waiting run", async () => {
      const { store } = await harness();
      const { run, approval } = await paused(store);
      expect(approval).toMatchObject({ runId: run.id, botId: "b1", tool: "host.exec", args: { cmd: "ls" }, status: "pending" });
      expect((await store.runs.get(run.id))?.status).toBe("waiting_approval");
      expect(await store.approvals.hasPending(run.id)).toBe(true);
      const rows = (await auditRows(store, (e) => e.runId === run.id && e.kind !== "run_start")).reverse();
      expect(rows.map((e) => [e.kind, e.decision, e.reason])).toEqual([
        ["approval", "requested", approval.id],
        ["run_end", "waiting_approval", approval.id],
      ]);
    });

    it("a late pause does not reopen a swept run; a resume of a closed run writes nothing", async () => {
      const { store } = await harness();
      const run = await started(store);
      expect((await store.atomic.sweepInterrupted("interrupted")).map((r) => r.id)).toEqual([run.id]);
      const before = (await auditRows(store)).length;
      const late = await store.atomic.pauseForApproval(run.id, { botId: run.botId, tool: "host.exec", args: {} }, {
        requested: d({ kind: "approval", runId: run.id, tool: "host.exec", decision: "requested" }),
        runEnd: d({ kind: "run_end", runId: run.id, decision: "waiting_approval" }),
      });
      expect(late).toBeUndefined();
      expect((await store.runs.get(run.id))?.status).toBe("error");
      expect(await store.approvals.hasPending(run.id)).toBe(false);
      expect(await auditRows(store)).toHaveLength(before);

      // A pending approval whose run was closed meanwhile: the decision loses and writes nothing.
      const other = await paused(store);
      await store.runs.finish(other.run.id, "error", "closed");
      const mark = (await auditRows(store)).length;
      await expect(store.atomic.decideAndResume(other.approval.id, "approved", "op", decisionAudit(other.run.id)))
        .rejects.toBeInstanceOf(NotPendingError);
      expect((await store.runs.get(other.run.id))?.status).toBe("error");
      expect((await store.approvals.get(other.approval.id))?.status).toBe("pending");
      expect(await auditRows(store)).toHaveLength(mark);
    });

    it("decideAndResume decides, resumes the run and audits; a second decision writes nothing", async () => {
      const { store } = await harness();
      const { run, approval } = await paused(store);
      await store.atomic.decideAndResume(approval.id, "approved", "op", decisionAudit(run.id));
      expect(await store.approvals.get(approval.id)).toMatchObject({ status: "approved", decidedBy: "op" });
      expect((await store.runs.get(run.id))?.status).toBe("running");
      const before = (await auditRows(store)).length;
      await expect(store.atomic.decideAndResume(approval.id, "rejected", "op", decisionAudit(run.id)))
        .rejects.toBeInstanceOf(NotPendingError);
      await expect(store.atomic.decideAndResume("missing", "rejected", "op", decisionAudit(run.id)))
        .rejects.toBeInstanceOf(NotPendingError);
      expect(await auditRows(store)).toHaveLength(before);
      expect(await auditRows(store, (e) => e.kind === "approval" && e.decision === "approve")).toHaveLength(1);
    });

    it("expireAndFinishRuns expires old pending approvals and their runs", async () => {
      const { store } = await harness();
      const { run, approval } = await paused(store);
      expect(await store.atomic.expireAndFinishRuns(new Date(0).toISOString(), expiryAudit)).toEqual([]);
      const out = await store.atomic.expireAndFinishRuns(future(), expiryAudit);
      expect(out.map((a) => [a.id, a.status])).toEqual([[approval.id, "expired"]]);
      expect((await store.approvals.get(approval.id))?.status).toBe("expired");
      expect((await store.runs.get(run.id))?.status).toBe("expired");
      expect(await auditRows(store, (e) => e.decision === "expired")).toHaveLength(2);
    });

    it("sweepInterrupted ends running runs and waiting runs without a pending approval", async () => {
      const { store } = await harness();
      const running = await started(store);
      const waiting = await paused(store);
      const orphan = await paused(store);
      await store.approvals.decide(orphan.approval.id, "approved", "op"); // decided, never resumed
      const swept = await store.atomic.sweepInterrupted("interrupted by restart");
      expect(swept.map((r) => r.id).sort()).toEqual([running.id, orphan.run.id].sort());
      for (const id of [running.id, orphan.run.id]) {
        expect(await store.runs.get(id)).toMatchObject({ status: "error", error: "interrupted by restart" });
        expect(await auditRows(store, (e) => e.runId === id && e.kind === "run_end" && e.decision === "error"))
          .toHaveLength(1);
      }
      expect((await store.runs.get(waiting.run.id))?.status).toBe("waiting_approval");
      expect(await store.atomic.sweepInterrupted("again")).toEqual([]);
    });

    it("claimSlot compares and sets next_run_at, then claims the minute", async () => {
      const { store } = await harness();
      const a = await newAutomation(store);
      const key = await store.atomic.claimSlot(a.id, T, T, T + 60_000);
      expect(key).toBeTruthy();
      expect((await store.automations.get(a.id))?.nextRunAt).toBe(T + 60_000);
      expect(await store.atomic.claimSlot(a.id, T, T, T + 60_000)).toBeNull(); // stale expectation
      expect((await store.automationRuns.list(a.id)).map((r) => [r.claimKey, r.status])).toEqual([[key, "claimed"]]);
      // The minute is already held: next_run_at still moves, but no second claim.
      expect(await store.atomic.claimSlot(a.id, T + 1_000, T + 60_000, T + 120_000)).toBeNull();
      expect((await store.automations.get(a.id))?.nextRunAt).toBe(T + 120_000);
      expect(await store.automationRuns.list(a.id)).toHaveLength(1);
    });

    it("claimSlot: a stale next_run_at does not claim", async () => {
      const { store } = await harness();
      const a = await newAutomation(store);
      const keys = await Promise.all([
        store.atomic.claimSlot(a.id, T, T, T + 60_000),
        store.atomic.claimSlot(a.id, T, T, T + 60_000),
      ]);
      expect(keys.filter((k) => k !== null)).toHaveLength(1);
    });

    it("claimSlot writes its audit rows only when the compare-and-set wins", async () => {
      const { store } = await harness();
      const a = await newAutomation(store);
      const skip = d({ kind: "automation_skip", actor: "scheduler", initiator: "scheduled", reason: "superseded by a later slot" });
      expect(await store.atomic.claimSlot(a.id, T, T, T + 60_000, { rows: [skip], at: T + 5_000 })).toBeTruthy();
      expect(await store.atomic.claimSlot(a.id, T, T, T + 60_000, { rows: [skip], at: T + 5_000 })).toBeNull();
      const rows = await auditRows(store, (e) => e.kind === "automation_skip");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.ts).toBe(new Date(T + 5_000).toISOString());
    });

    it("advanceSlot moves next_run_at by compare-and-set, with its audit rows, and claims nothing", async () => {
      const { store } = await harness();
      const a = await newAutomation(store);
      const skip = d({ kind: "automation_skip", actor: "scheduler", initiator: "scheduled", reason: "outside grace window" });
      const out = await Promise.all([
        store.atomic.advanceSlot(a.id, T, T + 60_000, [skip], T + 1_000, { skipped: true, disable: true }),
        store.atomic.advanceSlot(a.id, T, T + 60_000, [skip], T + 1_000, { skipped: true, disable: true }),
      ]);
      expect(out.filter(Boolean)).toHaveLength(1);
      expect(await store.automations.get(a.id)).toMatchObject({ nextRunAt: T + 60_000, lastStatus: "skipped", enabled: false });
      const rows = await auditRows(store, (e) => e.kind === "automation_skip");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.ts).toBe(new Date(T + 1_000).toISOString());
      expect(await store.automationRuns.list(a.id)).toEqual([]);
      // Without options it only moves the slot and audits.
      const b = await newAutomation(store);
      expect(await store.atomic.advanceSlot(b.id, T, null, [skip], T)).toBe(true);
      expect(await store.automations.get(b.id)).toMatchObject({ nextRunAt: null, enabled: true, lastStatus: null });
    });

    it("skipSlots audits the skip and closes only a claimed row", async () => {
      const { store } = await harness();
      const a = await newAutomation(store);
      const skip = d({ kind: "automation_skip", actor: "scheduler", initiator: "scheduled", args: { automationId: a.id }, reason: "busy" });
      await store.atomic.skipSlots(a.id, skip, T);
      expect(await auditRows(store, (e) => e.kind === "automation_skip")).toHaveLength(1);
      const key = (await store.atomic.claimSlot(a.id, T, T, T + 60_000))!;
      await store.atomic.skipSlots(a.id, { ...skip, reason: "disabled" }, T, key);
      expect((await store.automationRuns.list(a.id))[0]?.status).toBe("skipped");
      await store.atomic.skipSlots(a.id, { ...skip, reason: "disabled" }, T, key); // no longer claimed
      const skips = await auditRows(store, (e) => e.kind === "automation_skip");
      expect(skips).toHaveLength(2);
      expect(skips.every((e) => e.ts === new Date(T).toISOString())).toBe(true);
    });

    it("settleAutomationRun counts failures and disables at the limit, once", async () => {
      const { store } = await harness();
      const a = await newAutomation(store);
      const extra = d({ kind: "automation_delivery", actor: "scheduler", initiator: "scheduled", args: { automationId: a.id } });
      const results: boolean[] = [];
      for (let i = 0; i < 2; i += 1) {
        const key = (await store.atomic.claimSlot(a.id, T + i * 60_000, T + i * 60_000, T + (i + 1) * 60_000))!;
        const out = await store.atomic.settleAutomationRun(key, "error", null, settleResult(a.id, false, 2), i ? [extra] : []);
        expect(out.settled).toBe(true);
        results.push(out.disabled);
        if (i === 1) {
          expect(out.automation).toMatchObject({ enabled: false, consecutiveFailures: 2, lastStatus: "error" });
          expect(await store.atomic.settleAutomationRun(key, "ok", null, settleResult(a.id, true, 2), [extra]))
            .toEqual({ settled: false, disabled: false, automation: undefined });
        }
      }
      expect(results).toEqual([false, true]);
      const disabled = await auditRows(store, (e) => e.kind === "automation_disabled");
      expect(disabled).toHaveLength(1);
      expect(disabled[0]).toMatchObject({
        actor: "scheduler", initiator: "scheduled", args: { automationId: a.id, consecutiveFailures: 2 },
        reason: "too many consecutive failures", ts: new Date(T).toISOString(),
      });
      expect(await auditRows(store, (e) => e.kind === "automation_delivery")).toHaveLength(1);
      expect((await store.automationRuns.list(a.id)).every((r) => r.status === "error")).toBe(true);
    });

    it("settleAutomationRun: waiting_approval keeps the counter; null limit never disables; deleted is not counted", async () => {
      const { store } = await harness();
      const a = await newAutomation(store);
      const k1 = (await store.atomic.claimSlot(a.id, T, T, T + 60_000))!;
      await store.atomic.settleAutomationRun(k1, "error", null, settleResult(a.id, false, null), []);
      const k2 = (await store.atomic.claimSlot(a.id, T + 60_000, T + 60_000, T + 120_000))!;
      const run = await started(store);
      const w = await store.atomic.settleAutomationRun(k2, "waiting_approval", run.id, settleResult(a.id, false, 2), []);
      expect(w).toMatchObject({ settled: true, disabled: false });
      expect(w.automation).toMatchObject({ enabled: true, consecutiveFailures: 1, lastStatus: "waiting_approval" });
      expect(await store.automationRuns.byRunId(run.id)).toMatchObject({ claimKey: k2, status: "waiting_approval" });
      const k3 = (await store.atomic.claimSlot(a.id, T + 120_000, T + 120_000, T + 180_000))!;
      await store.automations.delete(a.id);
      const gone = await store.atomic.settleAutomationRun(k3, "error", null, settleResult(a.id, false, 1), []);
      expect(gone).toEqual({ settled: true, disabled: false, automation: undefined });
      expect(await auditRows(store, (e) => e.kind === "automation_disabled")).toHaveLength(0);
    });

    it("settleAutomationRun with countFailure false closes the row without touching the counter", async () => {
      const { store } = await harness();
      const a = await newAutomation(store);
      const key = (await store.atomic.claimSlot(a.id, T, T, T + 60_000))!;
      const out = await store.atomic.settleAutomationRun(key, "error", null,
        { ...settleResult(a.id, false, 1), countFailure: false }, [d({ kind: "automation_error", reason: "interrupted by restart" })]);
      expect(out).toMatchObject({ settled: true, disabled: false });
      expect(out.automation).toMatchObject({ enabled: true, consecutiveFailures: 0, lastStatus: "error" });
      expect((await store.automationRuns.list(a.id))[0]?.status).toBe("error");
      expect(await auditRows(store, (e) => e.kind === "automation_error")).toHaveLength(1);
    });

    it("receiveEvent writes the key, event_received and the claim", async () => {
      const { store } = await harness();
      const a = await newAutomation(store, { kind: "event" });
      const runId = randomUUID();
      const out = await store.atomic.receiveEvent(a.id, runId, T, { key: "k1", expiresAt: T + 1_000 },
        d({ kind: "event_received", runId, actor: "scheduler", initiator: "scheduled", args: { automationId: a.id } }));
      expect(out).toHaveProperty("key");
      const key = (out as { key: string }).key;
      expect(await store.automationRuns.list(a.id)).toMatchObject([{ claimKey: key, status: "claimed", scheduledFor: T }]);
      const rows = await auditRows(store, (e) => e.kind === "event_received");
      expect(rows).toMatchObject([{ runId, ts: new Date(T).toISOString() }]);
      await store.atomic.settleAutomationRun(key, "ok", runId, settleResult(a.id, true), []);
      // An expired key no longer counts as a replay.
      const again = await store.atomic.receiveEvent(a.id, randomUUID(), T + 2_000, { key: "k1", expiresAt: T + 3_000 },
        d({ kind: "event_received", actor: "scheduler", initiator: "scheduled" }));
      expect(again).toHaveProperty("key");
    });

    it("grants, deny and secret scope writes are audited", async () => {
      const { store } = await harness();
      await store.atomic.addGrantsAudited("b1", ["a.tool", "b.tool"], "architect", d({ kind: "grant", actor: "architect" }));
      await store.atomic.removeGrantsAudited("b1", ["b.tool"], d({ kind: "revoke", actor: "architect" }));
      expect(await store.grants.list("b1")).toEqual(["a.tool"]);
      await store.atomic.addDenyAudited("host.exec", d({ kind: "revoke", tool: "global_policy.deny" }));
      expect(await store.globalPolicy.denies()).toEqual(["host.exec"]);
      await store.atomic.addSecretScopeAudited("GH", "host.git:x/*", d({ kind: "grant", tool: "secret_scope" }));
      expect(await store.secretScopes.allowed("GH", "host.git:x/*")).toBe(true);
      expect((await auditRows(store)).map((e) => e.kind).reverse()).toEqual(["grant", "revoke", "revoke", "grant"]);
    });

    // ---- atomicity and races, for every backend ----

    it("audit failure leaves no write", async () => {
      const { store, failAuditInserts } = await harness();
      const a = await newAutomation(store, { kind: "event" });
      const { run, approval } = await paused(store);
      await store.atomic.addGrantsAudited("b2", ["keep.tool"], "architect", d({ kind: "grant", botId: "b2" }));
      await failAuditInserts(true);
      await expect(store.atomic.decideAndResume(approval.id, "approved", "op", decisionAudit(run.id))).rejects.toThrow();
      await expect(store.atomic.removeGrantsAudited("b2", ["keep.tool"], d({ kind: "revoke", botId: "b2" }))).rejects.toThrow();
      await expect(store.atomic.addDenyAudited("host.exec", d({ kind: "revoke" }))).rejects.toThrow();
      const id = randomUUID();
      await expect(store.atomic.startRun({ id, botId: "b1", threadId: "bot:b1:main", initiator: "manual" }, d({ kind: "run_start" })))
        .rejects.toThrow();
      await expect(store.atomic.addGrantsAudited("b1", ["a.tool"], "architect", d({ kind: "grant" }))).rejects.toThrow();
      const replay = { key: "k-fail", expiresAt: T + 1_000 };
      await expect(store.atomic.receiveEvent(a.id, randomUUID(), T, replay, d({ kind: "event_received" }))).rejects.toThrow();
      expect(await store.runs.get(id)).toBeUndefined();
      expect(await store.grants.list("b1")).toEqual([]);
      expect(await store.automationRuns.list(a.id)).toEqual([]);
      expect((await store.approvals.get(approval.id))?.status).toBe("pending");
      expect((await store.runs.get(run.id))?.status).toBe("waiting_approval");
      expect(await store.grants.list("b2")).toEqual(["keep.tool"]);
      expect(await store.globalPolicy.denies()).toEqual([]);
      await failAuditInserts(false);
      // The replay key was not burned.
      expect(await store.atomic.receiveEvent(a.id, randomUUID(), T, replay, d({ kind: "event_received" }))).toHaveProperty("key");
    });

    it("two decisions on one approval: one wins", async () => {
      const { store } = await harness();
      const { run, approval } = await paused(store);
      const out = await Promise.allSettled([
        store.atomic.decideAndResume(approval.id, "approved", "op1", decisionAudit(run.id)),
        store.atomic.decideAndResume(approval.id, "rejected", "op2", decisionAudit(run.id)),
      ]);
      expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
      const lost = out.filter((o): o is PromiseRejectedResult => o.status === "rejected");
      expect(lost).toHaveLength(1);
      expect(lost[0]?.reason).toBeInstanceOf(NotPendingError);
      expect(await auditRows(store, (e) => e.runId === run.id && e.kind === "approval" && e.decision === "approve"))
        .toHaveLength(1);
    });

    it("expire races expire", async () => {
      const { store } = await harness();
      const { run } = await paused(store);
      const [x, y] = await Promise.all([
        store.atomic.expireAndFinishRuns(future(), expiryAudit),
        store.atomic.expireAndFinishRuns(future(), expiryAudit),
      ]);
      expect(x.length + y.length).toBe(1);
      expect(await auditRows(store, (e) => e.runId === run.id && e.kind === "run_end" && e.decision === "expired"))
        .toHaveLength(1);
    });

    it("expire races decide", async () => {
      const { store } = await harness();
      const { run, approval } = await paused(store);
      const [expired, decided] = await Promise.allSettled([
        store.atomic.expireAndFinishRuns(future(), expiryAudit),
        store.atomic.decideAndResume(approval.id, "approved", "op", decisionAudit(run.id)),
      ]);
      const expiredWon = expired.status === "fulfilled" && expired.value.length === 1;
      const decidedWon = decided.status === "fulfilled";
      expect(Number(expiredWon) + Number(decidedWon)).toBe(1);
      if (!decidedWon) expect((decided as PromiseRejectedResult).reason).toBeInstanceOf(NotPendingError);
      expect((await store.approvals.get(approval.id))?.status).toBe(expiredWon ? "expired" : "approved");
    });

    it("replay in parallel runs once", async () => {
      const { store } = await harness();
      const a = await newAutomation(store, { kind: "event" });
      const replay = { key: "same", expiresAt: T + 1_000 };
      const out = await Promise.all([
        store.atomic.receiveEvent(a.id, randomUUID(), T, replay, d({ kind: "event_received" })),
        store.atomic.receiveEvent(a.id, randomUUID(), T, replay, d({ kind: "event_received" })),
      ]);
      expect(out.filter((o) => "key" in o)).toHaveLength(1);
      expect(out.filter((o) => "replayed" in o)).toHaveLength(1);
      expect(await auditRows(store, (e) => e.kind === "event_received")).toHaveLength(1);
    });

    it("busy does not burn the replay key", async () => {
      const { store } = await harness();
      const a = await newAutomation(store, { kind: "event" });
      const first = await store.atomic.receiveEvent(a.id, randomUUID(), T, { key: "k1", expiresAt: T + 1_000 }, d({ kind: "event_received" }));
      const replay = { key: "k2", expiresAt: T + 1_000 };
      expect(await store.atomic.receiveEvent(a.id, randomUUID(), T, replay, d({ kind: "event_received" }))).toEqual({ busy: true });
      await store.atomic.settleAutomationRun((first as { key: string }).key, "ok", null, settleResult(a.id, true), []);
      expect(await store.atomic.receiveEvent(a.id, randomUUID(), T, replay, d({ kind: "event_received" }))).toHaveProperty("key");
    });

    it("late finish does not revive a swept run", async () => {
      const { store } = await harness();
      const run = await started(store);
      await store.atomic.sweepInterrupted("interrupted by restart");
      expect(await store.atomic.finishRun(run.id, "ok", null, d({ kind: "run_end", runId: run.id, decision: "ok" }))).toBe(false);
      expect((await store.runs.get(run.id))?.status).toBe("error");
      expect(await auditRows(store, (e) => e.runId === run.id && e.kind === "run_end")).toHaveLength(1);
    });
    it("finishRun after sweepInterrupted closed the run does not change its status", async () => {
      const { store } = await harness();
      const run = await started(store);
      const [finished, swept] = await Promise.all([
        store.atomic.finishRun(run.id, "ok", null, d({ kind: "run_end", runId: run.id, decision: "ok" })),
        store.atomic.sweepInterrupted("interrupted by restart"),
      ]);
      expect(Number(finished) + swept.length).toBe(1);
      expect((await store.runs.get(run.id))?.status).toBe(finished ? "ok" : "error");
      expect(await auditRows(store, (e) => e.runId === run.id && e.kind === "run_end")).toHaveLength(1);
      expect(await store.atomic.finishRun(run.id, "error", "late", d({ kind: "run_end", runId: run.id, decision: "error" })))
        .toBe(false);
      expect((await store.runs.get(run.id))?.status).toBe(finished ? "ok" : "error");
    });

    it("finishAutomationRun closes a claimed run with its audit row; a settled one changes nothing", async () => {
      const { store } = await harness();
      const a = await newAutomation(store);
      const row = d({ kind: "automation_error", actor: "scheduler", initiator: "scheduled", args: { automationId: a.id }, reason: "boom" });
      const errors = () => auditRows(store, (e) => e.kind === "automation_error");
      const key = (await store.atomic.claimSlot(a.id, T, T, T + 60_000))!;
      expect(await store.atomic.finishAutomationRun(key, "error", "run-1", row, T)).toBe(true);
      expect(await store.automationRuns.byRunId("run-1")).toMatchObject({ claimKey: key, status: "error", runId: "run-1" });
      expect((await store.automationRuns.byRunId("run-1"))?.finishedAt).toBeTruthy();
      expect(await errors()).toHaveLength(1);
      // Already closed, by this op or by a settle: nothing changes, no audit row.
      expect(await store.atomic.finishAutomationRun(key, "ok", "run-2", row, T)).toBe(false);
      expect(await store.automationRuns.byRunId("run-1")).toMatchObject({ status: "error" });
      expect(await store.automationRuns.byRunId("run-2")).toBeUndefined();
      const settledKey = (await store.atomic.claimSlot(a.id, T + 60_000, T + 60_000, T + 120_000))!;
      expect((await store.atomic.settleAutomationRun(settledKey, "ok", "run-3", settleResult(a.id, true), [])).settled).toBe(true);
      expect(await store.atomic.finishAutomationRun(settledKey, "error", "run-4", row, T)).toBe(false);
      expect(await store.automationRuns.byRunId("run-3")).toMatchObject({ status: "ok" });
      expect(await errors()).toHaveLength(1);
    });

    it("two settles of one automation run: one wins", async () => {
      const { store } = await harness();
      const a = await newAutomation(store);
      const key = (await store.atomic.claimSlot(a.id, T, T, T + 60_000))!;
      const extra = d({ kind: "automation_delivery", actor: "scheduler", initiator: "scheduled" });
      const out = await Promise.all([
        store.atomic.settleAutomationRun(key, "error", null, settleResult(a.id, false, 1), [extra]),
        store.atomic.settleAutomationRun(key, "error", null, settleResult(a.id, false, 1), [extra]),
      ]);
      expect(out.filter((o) => o.settled)).toHaveLength(1);
      expect((await store.automations.get(a.id))?.consecutiveFailures).toBe(1);
      expect(await auditRows(store, (e) => e.kind === "automation_delivery")).toHaveLength(1);
      expect(await auditRows(store, (e) => e.kind === "automation_disabled")).toHaveLength(1);
    });

    it("expiry skips an approval decided meanwhile and expires the rest", async () => {
      const { store } = await harness();
      const one = await paused(store);
      const two = await paused(store);
      const [expired] = await Promise.all([
        store.atomic.expireAndFinishRuns(future(), (a, r) => {
          // Pure, but runs inside the pass: the other decision is already queued behind it.
          return expiryAudit(a, r);
        }),
        store.atomic.decideAndResume(two.approval.id, "approved", "op", decisionAudit(two.run.id)).catch(() => undefined),
      ]);
      const changed = new Set(expired.map((a) => a.id));
      expect(changed.has(one.approval.id)).toBe(true);
      for (const { run, approval } of [one, two]) {
        const status = (await store.approvals.get(approval.id))?.status;
        expect(status).toBe(changed.has(approval.id) ? "expired" : "approved");
        expect(await auditRows(store, (e) => e.runId === run.id && e.kind === "run_end" && e.decision === "expired"))
          .toHaveLength(changed.has(approval.id) ? 1 : 0);
      }
    });

    // ---- the rest of the port: every repo method, round trip ----

    it("bots and secret scopes round trip", async () => {
      const { store } = await harness();
      const a = await store.bots.create({ id: "bot-a", name: "a", purpose: "p", systemPrompt: "s", model: "m" });
      const b = await store.bots.create({ name: "b", purpose: "p", systemPrompt: "s", model: "m", subagents: [{ x: 1 }] });
      expect(await store.bots.get(a.id)).toEqual(a);
      expect(a.subagents).toEqual([]);
      expect((await store.bots.list()).map((x) => x.id).sort()).toEqual([a.id, b.id].sort());
      await store.bots.setSubagents(a.id, [{ name: "sub" }]);
      expect((await store.bots.get(a.id))?.subagents).toEqual([{ name: "sub" }]);
      await store.bots.delete(a.id);
      expect(await store.bots.get(a.id)).toBeUndefined();
      await expect(store.bots.create({ id: "Bad Id", name: "x", purpose: "p", systemPrompt: "s", model: "m" })).rejects.toThrow();

      await store.secretScopes.add("B", "host.git:x/*");
      await store.secretScopes.add("A", "host.git:x/*");
      await store.secretScopes.add("A", "mcp:y");
      await store.secretScopes.add("A", "mcp:y");
      expect(await store.secretScopes.allowed("A", "mcp:y")).toBe(true);
      expect(await store.secretScopes.allowed("B", "mcp:y")).toBe(false);
      expect(await store.secretScopes.names()).toEqual(["A", "B"]);
      expect(await store.secretScopes.listByPrefix("host.git:")).toEqual([
        { name: "A", scope: "host.git:x/*" }, { name: "B", scope: "host.git:x/*" },
      ]);
      expect(await store.secretScopes.listByScope("host.git:x/*")).toEqual(["A", "B"]);
      expect(await store.secretScopes.listByScope("none")).toEqual([]);
    });

    it("skills lifecycle: propose, clash, cap, approve, decide again, clash on approval", async () => {
      const { store, insertPendingSkill } = await harness();
      const p = (name: string) => ({ botId: "b1", name, description: "d", body: "corpo", runId: null, initiator: "manual" as const });
      const one = await store.skills.propose(p("one"), 2);
      expect(one).toMatchObject({ botId: "b1", name: "one", status: "pending", proposedRunId: null, decidedAt: null });
      await expect(store.skills.propose(p("one"), 2)).rejects.toBeInstanceOf(SkillConflictError);
      const two = await store.skills.propose(p("two"), 2);
      await expect(store.skills.propose(p("three"), 2)).rejects.toThrow(/limit 2/);
      expect(await auditRows(store, (e) => e.kind === "skill_proposed")).toHaveLength(2);

      const approved = await store.skills.decide(one.id, "approve", "op");
      expect(approved).toMatchObject({ status: "active", decidedBy: "op" });
      expect((await store.skills.active("b1", "one"))?.id).toBe(one.id);
      await expect(store.skills.decide(one.id, "reject", "op")).rejects.toBeInstanceOf(SkillConflictError);
      await expect(store.skills.decide("missing", "approve", "op")).rejects.toBeInstanceOf(SkillConflictError);
      expect((await store.skills.decide(two.id, "reject", "op")).status).toBe("rejected");
      expect(await store.skills.get(two.id)).toMatchObject({ status: "rejected" });

      // A second "one" pending (only reachable around propose): approving it clashes and writes nothing.
      const dup = await insertPendingSkill("b1", "one");
      const before = (await auditRows(store)).length;
      await expect(store.skills.decide(dup, "approve", "op")).rejects.toBeInstanceOf(SkillConflictError);
      expect(await auditRows(store)).toHaveLength(before);
      expect((await store.skills.get(dup))?.status).toBe("pending");

      expect((await store.skills.list({ botId: "b1" })).map((x) => x.id)).toHaveLength(3);
      expect((await store.skills.list({ status: "active" })).map((x) => x.id)).toEqual([one.id]);
      expect((await store.skills.list({ status: "pending", botId: "b1" })).map((x) => x.id)).toEqual([dup]);
    });

    it("automations round trip keeps epochs above 2^31 and the types", async () => {
      const { store } = await harness();
      const big = 2 ** 40 + 7;
      const a = await store.automations.create({
        botId: "b1", owner: "op", schedule: { kind: "every", everyMs: 60_000 }, message: "m", toolsAllow: ["x.tool"],
        session: "main", delivery: { kind: "none" }, limits: { maxMs: 5 }, nextRunAt: big, enabled: false,
      });
      expect(a).toMatchObject({
        enabled: false, nextRunAt: big, lastRunAt: null, consecutiveFailures: 0, lastStatus: null,
        toolsAllow: ["x.tool"], delivery: { kind: "none" }, limits: { maxMs: 5 },
      });
      expect(typeof a.enabled).toBe("boolean");
      expect(typeof a.nextRunAt).toBe("number");
      expect((await store.automations.list()).map((x) => x.id)).toEqual([a.id]);
      expect((await store.automations.list("b1")).map((x) => x.id)).toEqual([a.id]);
      expect(await store.automations.list("other")).toEqual([]);
      expect(await store.automations.listEnabled()).toEqual([]);
      await store.automations.setEnabled(a.id, true);
      expect((await store.automations.listEnabled()).map((x) => x.id)).toEqual([a.id]);
      await store.automations.setNextRun(a.id, big + 60_000);
      await store.automations.recordResult(a.id, "error", false, big + 1);
      await store.automations.recordResult(a.id, "error", false, big + 2);
      let got = await store.automations.get(a.id);
      expect(got).toMatchObject({ enabled: true, nextRunAt: big + 60_000, lastRunAt: big + 2, lastStatus: "error", consecutiveFailures: 2 });
      expect(typeof got?.lastRunAt).toBe("number");
      expect(typeof got?.consecutiveFailures).toBe("number");
      await store.automations.recordStatus(a.id, "skipped", big + 3);
      expect(await store.automations.get(a.id)).toMatchObject({ lastRunAt: big + 3, lastStatus: "skipped", consecutiveFailures: 2 });
      await store.automations.recordResult(a.id, "ok", true, big + 4);
      got = await store.automations.get(a.id);
      expect(got).toMatchObject({ lastStatus: "ok", consecutiveFailures: 0 });
      await store.automations.setNextRun(a.id, null);
      expect((await store.automations.get(a.id))?.nextRunAt).toBeNull();

      // Automation runs: claims in two minutes, finish, listings.
      const later = big + 60_000;
      expect(await store.automationRuns.claim(a.id, big)).toBe(true);
      expect(await store.automationRuns.claim(a.id, later)).toBe(true);
      const slot = claimKey(a.id, later);
      const runs = await store.automationRuns.list(a.id);
      expect(runs.map((r) => r.scheduledFor)).toEqual([later, big]);
      expect(typeof runs[0]?.scheduledFor).toBe("number");
      expect((await store.automationRuns.listByStatus("claimed")).map((r) => r.scheduledFor)).toEqual([big, later]);
      expect(await store.atomic.finishAutomationRun(slot, "ok", "run-9",
        d({ kind: "automation_error", actor: "scheduler", initiator: "scheduled", args: { automationId: a.id } }), big)).toBe(true);
      expect(await store.automationRuns.byRunId("run-9")).toMatchObject({ claimKey: slot, status: "ok", runId: "run-9" });
      expect((await store.automationRuns.byRunId("run-9"))?.finishedAt).toBeTruthy();
      expect(await store.automationRuns.byRunId("none")).toBeUndefined();
      await store.automations.delete(a.id);
      expect(await store.automations.get(a.id)).toBeUndefined();
    });

    it("audit feed: append, feed, feedHead, recent, runStartArgs, list by bot", async () => {
      const { store } = await harness();
      const start = await store.audit.feedHead();
      expect(parseFeedCursor(store.kind, start)).toBe(start);
      const empty = await store.audit.recent({});
      expect(empty.entries).toEqual([]);
      expect(parseFeedCursor(store.kind, empty.head)).toBe(empty.head);
      const at = (e: Partial<AuditEntry> & Pick<AuditEntry, "kind">) =>
        store.audit.append({ ...entry, ts: new Date().toISOString(), ...e });
      const s1 = await at({ kind: "run_start", botId: "b1", runId: "r1", args: { message: "first" } });
      const s2 = await at({ kind: "run_start", botId: "b1", runId: "r1", args: { message: "resume" } });
      const s3 = await at({ kind: "tool_call", botId: "b2", runId: "r2", tool: "t", decision: "allow", reason: "why" });
      expect([typeof s1, s2 > s1, s3 > s2]).toEqual(["number", true, true]);
      const all = await feedUntil(store, start, 3);
      expect(all.map((x) => x.entry.seq)).toEqual([s1, s2, s3]);
      const first = await store.audit.feed(start, 1);
      expect(first.entries.map((x) => x.entry.seq)).toEqual([s1]);
      // A full page resumes from its last row.
      expect(first.head).toBe(first.entries[0]!.cursor);
      expect((await store.audit.feed(first.head, 10)).entries.map((x) => x.entry.seq)).toEqual([s2, s3]);
      const last = (await store.audit.feed(all[1]!.cursor, 10)).entries;
      expect(last.map((x) => x.entry.seq)).toEqual([s3]);
      expect(last[0]!.entry).toMatchObject({ seq: s3, botId: "b2", runId: "r2", kind: "tool_call", tool: "t", decision: "allow", reason: "why" });
      expect(last[0]!.entry).not.toHaveProperty("args");
      const tail = await store.audit.feed(all[2]!.cursor, 10);
      expect(tail.entries).toEqual([]);
      expect(parseFeedCursor(store.kind, tail.head)).toBe(tail.head);
      expect(await store.audit.runStartArgs("r1")).toEqual({ message: "first" });
      expect(await store.audit.runStartArgs("r2")).toBeUndefined();
      expect((await store.audit.list({ botId: "b1" })).map((e) => e.seq)).toEqual([s2, s1]);
      expect((await store.audit.list({ limit: 1 })).map((e) => e.seq)).toEqual([s3]);
      const recent = await store.audit.recent({ botId: "b1" });
      expect(recent.entries.map((e) => e.seq)).toEqual([s2, s1]);
      // A reader that starts from the head of `recent` misses nothing written after it.
      const s4 = await at({ kind: "run_end", botId: "b1", runId: "r1", decision: "ok" });
      expect((await feedUntil(store, recent.head, 1)).map((x) => x.entry.seq)).toContain(s4);
      const lag = await store.audit.feedLag();
      if (lag.lagMs === null) expect(lag.reason).toBeTruthy();
      else expect(lag.lagMs).toBeGreaterThanOrEqual(0);
    });

    it("feed never skips a row committed out of order", async () => {
      const h = await harness();
      const { store } = h;
      const start = await store.audit.feedHead();
      const row = (reason: string): AuditEntry => ({ ...entry, ts: new Date().toISOString(), reason });
      const writer = await h.openAuditWriter?.();
      if (writer) {
        // A inserts first (its xid is older), B inserts and commits while A is still open.
        await writer.append(row("A"));
        await store.audit.append(row("B"));
        expect((await store.audit.feed(start, 100)).entries.map((x) => x.entry.reason)).toEqual([]);
        await writer.commit();
      } else {
        await store.audit.append(row("A"));
        await store.audit.append(row("B"));
      }
      expect((await feedUntil(store, start, 2)).map((x) => x.entry.reason)).toEqual(["A", "B"]);
    });

    it("feedHead does not skip open transactions", async () => {
      const h = await harness();
      const { store } = h;
      const row = (reason: string): AuditEntry => ({ ...entry, ts: new Date().toISOString(), reason });
      const writer = await h.openAuditWriter?.();
      let head: string;
      if (writer) {
        await writer.append(row("open"));
        await store.audit.append(row("committed"));
        head = await store.audit.feedHead();
        await writer.commit();
      } else {
        head = await store.audit.feedHead();
        await store.audit.append(row("open"));
      }
      expect((await feedUntil(store, head, 1)).map((x) => x.entry.reason)).toContain("open");
    });

    it("MCP servers, tools and tokens", async () => {
      const { store } = await harness();
      const s = await store.mcpServers.create({ id: "srv-1", name: "S", kind: "hosted", scope: "bot:b1" });
      const ext = await store.mcpServers.create({ name: "E", kind: "external", scope: "global", url: "https://x", authSecretRef: "secret:T" });
      expect(s).toMatchObject({ id: "srv-1", url: null, authSecretRef: null });
      expect(ext).toMatchObject({ kind: "external", url: "https://x", authSecretRef: "secret:T" });
      await expect(store.mcpServers.create({ id: "Bad_Id", name: "x", kind: "hosted", scope: "g" })).rejects.toThrow();
      expect(await store.mcpServers.get(s.id)).toEqual(s);
      expect((await store.mcpServers.list("bot:b1")).map((x) => x.id)).toEqual([s.id]);
      expect(await store.mcpServers.list()).toHaveLength(2);

      await store.mcpTools.upsert({ serverId: s.id, name: "t", kind: "http", spec: { url: "a" } });
      await store.mcpTools.upsert({ serverId: s.id, name: "t", kind: "script", spec: { src: "b" } });
      await store.mcpTools.upsert({ serverId: s.id, name: "a", kind: "http", spec: null });
      expect(await store.mcpTools.get(s.id, "t")).toEqual({ serverId: s.id, name: "t", kind: "script", spec: { src: "b" } });
      expect((await store.mcpTools.list(s.id)).map((t) => t.name)).toEqual(["a", "t"]);
      await store.mcpTools.delete(s.id, "a");
      expect((await store.mcpTools.list(s.id)).map((t) => t.name)).toEqual(["t"]);
      await store.mcpServers.delete(s.id);
      expect(await store.mcpServers.get(s.id)).toBeUndefined();
      expect(await store.mcpTools.list(s.id)).toEqual([]);
      expect(await store.mcpTools.get(s.id, "t")).toBeUndefined();

      const tok = await store.mcpTokens.issue("b1");
      expect(tok).toMatch(/^[0-9a-f]{64}$/);
      expect(await store.mcpTokens.botFor(tok)).toBe("b1");
      await store.mcpTokens.revoke(tok);
      expect(await store.mcpTokens.botFor(tok)).toBeUndefined();
    });

    describe("mcp oauth", () => {
      const oauthServer = async (store: Store, id = "gh") =>
        store.mcpServers.create({ id, name: "GH", kind: "external", scope: "global", url: "https://x", auth: "oauth", oauthScopes: ["read"] });
      const oauthAudit = (serverId: string, decision: string): AuditDraft =>
        d({ kind: "mcp_oauth", botId: null, tool: serverId, decision });

      it("create: the auth column, and a login_required row for oauth", async () => {
        const { store } = await harness();
        const s = await oauthServer(store);
        expect(s.auth).toBe("oauth");
        expect(await store.mcpOAuth.get("gh")).toMatchObject({
          serverId: "gh", status: "login_required", scopes: ["read"], version: 0, clientInfo: null, redirectUri: null,
          discovery: null, tokens: null, expiresAt: null, connectedAt: null, lastError: null,
        });
        expect((await store.mcpServers.create({ name: "A", kind: "external", scope: "g", url: "https://a", authSecretRef: "secret:T" })).auth).toBe("secret");
        const none = await store.mcpServers.create({ id: "plain", name: "B", kind: "external", scope: "g", url: "https://b" });
        expect(none.auth).toBe("none");
        expect(await store.mcpOAuth.get("plain")).toBeUndefined();
        await store.mcpServers.create({ id: "noscopes", name: "C", kind: "external", scope: "g", url: "https://c", auth: "oauth" });
        expect((await store.mcpOAuth.get("noscopes"))?.scopes).toBeNull();
        expect((await store.mcpOAuth.list()).map((r) => r.serverId).sort()).toEqual(["gh", "noscopes"]);
      });

      it("saveClient and saveDiscovery write their own columns", async () => {
        const { store } = await harness();
        await oauthServer(store);
        await store.mcpOAuth.saveClient("gh", "sealed-client", "http://localhost/oauth/callback");
        await store.mcpOAuth.saveDiscovery("gh", "{\"a\":1}");
        expect(await store.mcpOAuth.get("gh")).toMatchObject({
          clientInfo: "sealed-client", redirectUri: "http://localhost/oauth/callback", discovery: "{\"a\":1}", status: "login_required",
        });
      });

      it("saveTokens writes only at the expected version, then bumps it", async () => {
        const { store } = await harness();
        await oauthServer(store);
        expect(await store.mcpOAuth.saveTokens("gh", "t1", 1, 0)).toBe(true);
        expect(await store.mcpOAuth.saveTokens("gh", "t2", 2, 0)).toBe(false);
        expect(await store.mcpOAuth.get("gh")).toMatchObject({ tokens: "t1", expiresAt: 1, version: 1 });
        expect(await store.mcpOAuth.saveTokens("gh", "t3", null, 1)).toBe(true);
        expect(await store.mcpOAuth.get("gh")).toMatchObject({ tokens: "t3", expiresAt: null, version: 2 });
      });

      it("consumeOAuthState is single use and expires after ten minutes", async () => {
        const { store } = await harness();
        await oauthServer(store);
        const now = 10_000_000;
        await store.mcpOAuth.putPending({ state: "s1", serverId: "gh", codeVerifier: "v1", createdAt: now - 1_000 });
        expect(await store.atomic.consumeOAuthState("s1", now)).toEqual({ serverId: "gh", codeVerifier: "v1" });
        expect(await store.atomic.consumeOAuthState("s1", now)).toBeUndefined();
        await store.mcpOAuth.putPending({ state: "old", serverId: "gh", codeVerifier: "v2", createdAt: now - 600_001 });
        expect(await store.atomic.consumeOAuthState("old", now)).toBeUndefined();
        expect(await store.atomic.consumeOAuthState("never-issued", now)).toBeUndefined();
        await store.mcpOAuth.putPending({ state: "edge", serverId: "gh", codeVerifier: "v3", createdAt: now - 600_000 });
        expect(await store.atomic.consumeOAuthState("edge", now)).toBeUndefined();
        await store.mcpOAuth.putPending({ state: "fresh", serverId: "gh", codeVerifier: "v4", createdAt: now - 599_999 });
        expect(await store.atomic.consumeOAuthState("fresh", now)).toEqual({ serverId: "gh", codeVerifier: "v4" });
      });

      it("finishOAuthLogin connects with its audit row, or writes nothing when the audit fails", async () => {
        const { store, failAuditInserts } = await harness();
        await oauthServer(store);
        await store.mcpOAuth.saveTokens("gh", "old", 1, 0);
        await store.atomic.markOAuth("gh", "error", "boom", oauthAudit("gh", "failed"));
        await failAuditInserts(true);
        await expect(store.atomic.finishOAuthLogin("gh", "tok", 5, oauthAudit("gh", "connected"))).rejects.toThrow();
        await failAuditInserts(false);
        expect(await store.mcpOAuth.get("gh")).toMatchObject({ status: "error", tokens: "old", version: 1 });

        await store.atomic.finishOAuthLogin("gh", "tok", 5, oauthAudit("gh", "connected"));
        const row = await store.mcpOAuth.get("gh");
        expect(row).toMatchObject({ status: "connected", tokens: "tok", expiresAt: 5, lastError: null, version: 2 });
        expect(row?.connectedAt).toBeTruthy();
        const rows = await auditRows(store, (e) => e.kind === "mcp_oauth" && e.decision === "connected");
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ tool: "gh", botId: null });
      });

      it("markOAuth sets the status and error with its audit row; onlyFrom guards the source status", async () => {
        const { store } = await harness();
        await oauthServer(store);
        expect(await store.atomic.markOAuth("gh", "expired", "x", oauthAudit("gh", "expired"), "connected")).toBe(false);
        expect(await auditRows(store, (e) => e.kind === "mcp_oauth")).toHaveLength(0);
        expect((await store.mcpOAuth.get("gh"))?.status).toBe("login_required");

        expect(await store.atomic.markOAuth("gh", "error", "bad", oauthAudit("gh", "failed"))).toBe(true);
        expect(await store.mcpOAuth.get("gh")).toMatchObject({ status: "error", lastError: "bad" });
        expect(await store.atomic.markOAuth("gh", "expired", "late", oauthAudit("gh", "expired"), "error")).toBe(true);
        expect(await store.mcpOAuth.get("gh")).toMatchObject({ status: "expired", lastError: "late" });
        expect(await auditRows(store, (e) => e.kind === "mcp_oauth")).toHaveLength(2);
        expect(await store.atomic.markOAuth("missing", "error", "x", oauthAudit("missing", "failed"))).toBe(false);
        expect(await auditRows(store, (e) => e.tool === "missing")).toHaveLength(0);
      });

      it("putPending keeps one pending state per server: a new one drops the older ones", async () => {
        const { store } = await harness();
        await oauthServer(store);
        await oauthServer(store, "other");
        await store.mcpOAuth.putPending({ state: "a1", serverId: "gh", codeVerifier: "v1", createdAt: 1_000 });
        await store.mcpOAuth.putPending({ state: "b1", serverId: "other", codeVerifier: "w1", createdAt: 1_000 });
        await store.mcpOAuth.putPending({ state: "a2", serverId: "gh", codeVerifier: "v2", createdAt: 1_500 });
        expect(await store.atomic.consumeOAuthState("a1", 2_000)).toBeUndefined();
        expect(await store.atomic.consumeOAuthState("a2", 2_000)).toEqual({ serverId: "gh", codeVerifier: "v2" });
        expect(await store.atomic.consumeOAuthState("b1", 2_000)).toEqual({ serverId: "other", codeVerifier: "w1" });
      });

      it("deleting the server removes its oauth row and its pending states", async () => {
        const { store } = await harness();
        await oauthServer(store);
        await oauthServer(store, "other");
        await store.mcpOAuth.putPending({ state: "p1", serverId: "gh", codeVerifier: "v", createdAt: 1_000 });
        await store.mcpOAuth.putPending({ state: "p2", serverId: "other", codeVerifier: "v", createdAt: 1_000 });
        await store.mcpServers.delete("gh");
        expect(await store.mcpOAuth.get("gh")).toBeUndefined();
        expect(await store.atomic.consumeOAuthState("p1", 2_000)).toBeUndefined();
        expect(await store.mcpOAuth.get("other")).toBeDefined();
        expect(await store.atomic.consumeOAuthState("p2", 2_000)).toEqual({ serverId: "other", codeVerifier: "v" });
      });
    });

    it("run and approval listings: status, finish, thread, bot order with a same-millisecond tiebreaker", async () => {
      const { store } = await harness();
      const ids: string[] = [];
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_700_000_000_000);
      let approvalId = "";
      try {
        for (let i = 0; i < 2; i += 1) {
          ids.push((await store.runs.start({ botId: "b1", threadId: "th", initiator: "manual" })).id);
        }
        const other = await store.runs.start({ id: "explicit-run", botId: "b2", threadId: "th2", initiator: "scheduled" });
        expect(other).toMatchObject({ id: "explicit-run", status: "running", finishedAt: null, error: null });
        approvalId = (await store.approvals.create({ runId: ids[0]!, botId: "b1", tool: "host.exec", args: { cmd: "ls" } })).id;
        vi.setSystemTime(1_700_000_010_000);
      } finally {
        vi.useRealTimers();
      }
      expect((await store.runs.listByBot("b1")).map((r) => r.id)).toEqual([...ids].reverse());
      expect((await store.runs.listByBot("b1", 1)).map((r) => r.id)).toEqual([ids[1]]);
      expect((await store.runs.list({ limit: 2 })).map((r) => r.id)).toEqual(["explicit-run", ids[1]]);
      expect((await store.runs.listByStatus("running")).map((r) => r.id)).toEqual([...ids, "explicit-run"]);

      await store.runs.setStatus(ids[0]!, "waiting_approval");
      await store.runs.setStatus(ids[1]!, "waiting_approval");
      expect((await store.runs.waitingOnThread("th")).map((r) => r.id)).toEqual(ids);
      expect(await store.runs.waitingOnThread("th2")).toEqual([]);
      await store.runs.finish(ids[1]!, "error", "boom");
      expect(await store.runs.get(ids[1]!)).toMatchObject({ status: "error", error: "boom" });
      expect((await store.runs.get(ids[1]!))?.finishedAt).toBeTruthy();
      await store.runs.finish("explicit-run", "ok");
      expect(await store.runs.get("explicit-run")).toMatchObject({ status: "ok", error: null });

      const a = await store.approvals.get(approvalId);
      expect(a).toMatchObject({ runId: ids[0], botId: "b1", tool: "host.exec", args: { cmd: "ls" }, status: "pending", decidedAt: null });
      expect((await store.approvals.listPending()).map((x) => x.id)).toEqual([approvalId]);
      expect((await store.approvals.listPending("b1")).map((x) => x.id)).toEqual([approvalId]);
      expect(await store.approvals.listPending("b2")).toEqual([]);
      expect(await store.approvals.expireOlderThan(3_600_000_000_000)).toEqual([]); // older than ~114 years: none
      const expired = await store.approvals.expireOlderThan(1_000);
      expect(expired.map((x) => [x.id, x.status, x.decidedBy])).toEqual([[approvalId, "expired", "system"]]);
      expect(await store.approvals.listPending()).toEqual([]);
      expect(await store.approvals.decide(approvalId, "approved", "op")).toBe(false);
    });
  });
}
