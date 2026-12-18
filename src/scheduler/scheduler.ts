import type { BotRunner, RunOutcome } from "../bots/runner.ts";
import { secretsForCaps } from "../bots/factory.ts";
import { maskSecrets } from "../policy/mask.ts";
import type { SecretCache } from "../policy/secret-cache.ts";
import type { Capability } from "../policy/capabilities.ts";
import type { AuditDraft, Store } from "../store/port.ts";
import { claimKey, type Automation } from "../store/types.ts";
import { nextRunAt, type Schedule } from "./schedule.ts";
import { pinnedFetch } from "../host/pinned-fetch.ts";
import { resolveWebhookTarget, type WebhookOpts } from "./webhook.ts";
// --- item 5: event triggers ---
import { randomUUID } from "node:crypto";
import { eventMessage } from "./inbound.ts";

export const DEFAULT_MAX_CONCURRENT = 4;
export const DEFAULT_MAX_FAILURES = 5;
export const DEFAULT_GRACE_MS = 10 * 60_000;
/** Slots are minute-granular; polling more often than this only adds latency below the claim resolution. */
export const DEFAULT_TICK_MS = 15_000;
const WEBHOOK_TIMEOUT_MS = 10_000;
/** Upper bound on slots walked when catching up on a non-`every` schedule. */
const MAX_CATCHUP_STEPS = 10_000;

export type SchedulerDeps = {
  store: Store;
  runner: BotRunner;
  now?: () => number;
  maxConcurrent?: number;
  graceMs?: number;
  maxFailures?: number;
  tickMs?: number;
  fetch?: typeof fetch;
  /** Webhook url checks (injectable resolver for tests). */
  webhook?: WebhookOpts;
  /** The global masking list: every text the scheduler sends out is masked with it. */
  secretCache: Pick<SecretCache, "list">;
};

/** What `triggerEvent` answers: the run started, the automation cannot run now, or the request was seen before. */
export type TriggerResult = { runId: string } | { busy: true } | { replayed: true };

/** The `automation_error` row of a scheduler failure. */
const errorDraft = (botId: string | null, automationId: string | null, err: unknown): AuditDraft => ({
  botId, runId: null, actor: "scheduler", initiator: "scheduled",
  kind: "automation_error", args: automationId ? { automationId } : undefined, reason: (err as Error)?.message ?? String(err),
});

/** A scheduler audit row (actor `scheduler`, initiator `scheduled`). */
const draft = (e: Pick<AuditDraft, "botId" | "kind"> & Partial<AuditDraft>): AuditDraft =>
  ({ runId: null, actor: "scheduler", initiator: "scheduled", ...e });

/**
 * Runs due automations through the BotRunner. Every slot is claimed in the store before it runs, by
 * compare-and-set on `next_run_at`, so a restart or a second process never runs it twice. The slot
 * is advanced before the run starts: a crash mid-run loses that slot (at most once) instead of repeating it.
 *
 * Failure accounting: `ok` resets the counter; `error`/`expired`/a thrown runner error add one;
 * `waiting_approval` is neither (a human decides later), so it is recorded without touching the counter.
 * When that run later ends (resume or approval expiry), `settleRun` records the final outcome; the
 * runner calls it through `wireAutomationOutcomes`.
 *
 * One run per automation: a slot that comes due while the automation's previous run is still in
 * flight in this process is skipped (audited, `next_run_at` advances).
 */
export class Scheduler {
  private readonly store: Store;
  private readonly runner: BotRunner;
  private readonly now: () => number;
  private readonly maxConcurrent: number;
  private readonly graceMs: number;
  private readonly maxFailures: number;
  private readonly tickMs: number;
  /** Tests only. Absent: deliver with `pinnedFetch` to the checked address. */
  private readonly fetchFn?: typeof fetch;
  private readonly webhook?: WebhookOpts;
  private readonly secretCache: Pick<SecretCache, "list">;
  private timer?: NodeJS.Timeout;
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly inflight = new Set<Promise<unknown>>();
  /** Scheduled automation ids with a run queued or running in this process. */
  private readonly busy = new Set<string>();

  constructor(deps: SchedulerDeps) {
    this.store = deps.store;
    this.runner = deps.runner;
    this.now = deps.now ?? Date.now;
    this.maxConcurrent = deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
    this.graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
    this.maxFailures = deps.maxFailures ?? DEFAULT_MAX_FAILURES;
    this.tickMs = deps.tickMs ?? DEFAULT_TICK_MS;
    this.fetchFn = deps.fetch;
    this.webhook = deps.webhook;
    this.secretCache = deps.secretCache;
  }

  /** Handle every enabled automation whose slot is due; resolves when their runs finish. */
  tick(): Promise<void> {
    const p = this.doTick();
    this.inflight.add(p);
    void p.then(() => this.inflight.delete(p), () => this.inflight.delete(p));
    return p;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch((err) => this.auditError(null, null, err)); }, this.tickMs);
    this.timer.unref();
  }

  /** Stop polling and wait for runs already started. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  private async doTick(): Promise<void> {
    const now = this.now();
    const jobs: Promise<void>[] = [];
    for (const a of await this.store.automations.listEnabled()) {
      if (a.nextRunAt == null || a.nextRunAt > now) continue;
      try {
        // A wrapper, not the run itself: awaiting the run here would serialize every automation.
        const queued = await this.prepare(a, now);
        if (queued) jobs.push(queued.run);
      } catch (err) {
        // One bad row must not starve the others. The row stays due, so each tick counts a failure
        // and the automation is disabled at the limit.
        await this.failRow(a, now, err);
      }
    }
    await Promise.all(jobs);
  }

  /** Never rejects: there is nothing left to report a failed audit write to. */
  private async auditError(botId: string | null, automationId: string | null, err: unknown): Promise<void> {
    try {
      await this.store.audit.append({ ts: new Date(this.now()).toISOString(), ...errorDraft(botId, automationId, err) });
    } catch { /* nothing left to report to */ }
  }

  private async failRow(a: Automation, now: number, err: unknown): Promise<void> {
    await this.auditError(a.botId, a.id, err);
    try {
      await this.store.automations.recordResult(a.id, "error", false, now);
      if (((await this.store.automations.get(a.id))?.consecutiveFailures ?? 0) >= this.maxFailures) {
        await this.store.automations.setEnabled(a.id, false);
      }
    } catch { /* keep the tick alive */ }
  }

  /**
   * Decide what to do with one due automation. Returns the queued run, if any. Every path moves
   * `next_run_at` by compare-and-set from the value this tick read: a second tick (or process) that
   * read the same row loses, and writes nothing.
   */
  private async prepare(a: Automation, now: number): Promise<{ run: Promise<void> } | undefined> {
    const schedule = a.schedule as Schedule;
    const first = a.nextRunAt!;
    const { latest, skipped, count, upcoming } = this.catchUp(schedule, first, now);
    const rows: AuditDraft[] = count
      ? [draft({ botId: a.botId, kind: "automation_skip", args: { automationId: a.id, count, slots: skipped }, reason: "superseded by a later slot" })]
      : [];
    const skipLatest = (reason: string) =>
      draft({ botId: a.botId, kind: "automation_skip", args: { automationId: a.id, count: 1, slots: [latest] }, reason });
    const stale = now - latest > this.graceMs;
    const oneShot = schedule.kind === "at";
    if (stale) {
      await this.store.atomic.advanceSlot(a.id, first, upcoming, [...rows, skipLatest("outside grace window")], now,
        { skipped: true, disable: oneShot });
      return undefined;
    }
    if (this.busy.has(a.id)) {
      // Checked before the claim, so a busy slot leaves no orphan `claimed` row.
      await this.store.atomic.advanceSlot(a.id, first, upcoming, [...rows, skipLatest("busy")], now);
      return undefined;
    }
    const key = await this.store.atomic.claimSlot(a.id, latest, first, upcoming, { rows, at: now });
    if (!key) return undefined; // another tick or process holds this slot
    return { run: this.queue(a, latest, oneShot) };
  }

  /** Walk slots from `first`; return the latest one <= now, the older ones, and the first slot after now. */
  private catchUp(schedule: Schedule, first: number, now: number) {
    const skipped: number[] = [];
    let count = 0;
    let latest = first;
    if (schedule.kind === "every") {
      // Closed form: a long outage must not cost one iteration per missed slot.
      const steps = Math.floor((now - first) / schedule.everyMs);
      latest = first + steps * schedule.everyMs;
      for (let i = Math.max(0, steps - 20); i < steps; i++) skipped.push(first + i * schedule.everyMs);
      return { latest, skipped, count: steps, upcoming: latest + schedule.everyMs };
    }
    let upcoming = nextRunAt(schedule, latest);
    for (let i = 0; upcoming != null && upcoming <= now && i < MAX_CATCHUP_STEPS; i++) {
      if (skipped.push(latest) > 20) skipped.shift();
      count++;
      latest = upcoming;
      upcoming = nextRunAt(schedule, latest);
    }
    return { latest, skipped, count, upcoming };
  }

  private queue(a: Automation, slot: number, oneShot: boolean): Promise<void> {
    this.busy.add(a.id); // at queue time, so a slot due while this one waits for capacity is skipped too
    const p = this.withSlot(() => this.execute(a.id, slot, oneShot)).finally(() => this.busy.delete(a.id));
    this.inflight.add(p);
    void p.then(() => this.inflight.delete(p), () => this.inflight.delete(p));
    return p;
  }

  private async withSlot(fn: () => Promise<void>): Promise<void> {
    if (this.active >= this.maxConcurrent) await new Promise<void>((res) => this.waiting.push(res));
    else this.active++;
    try {
      await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next(); // hand the slot over without releasing it
      else this.active--;
    }
  }

  private async execute(automationId: string, slot: number, oneShot: boolean): Promise<void> {
    const key = claimKey(automationId, slot);
    // Re-read right before running: the row may have changed while the run waited for capacity.
    const a = await this.store.automations.get(automationId);
    if (!a || !a.enabled) {
      await this.store.atomic.skipSlots(automationId, draft({
        botId: a?.botId ?? null, kind: "automation_skip", args: { automationId, count: 1, slots: [slot] }, reason: a ? "disabled" : "deleted",
      }), this.now(), key);
      return;
    }
    let outcome: RunOutcome;
    try {
      outcome = await this.runner.run(a.botId, {
        message: a.message,
        session: a.session as "main" | "isolated",
        initiator: "scheduled",
        // R14: an empty list means "no narrowing", not "no tools".
        toolsAllow: a.toolsAllow.length ? (a.toolsAllow as Capability[]) : undefined,
      });
    } catch (err) {
      outcome = { runId: "", status: "error", reply: (err as Error).message };
    }
    await this.settle(a.id, key, outcome);
    if (oneShot) await this.store.automations.setEnabled(a.id, false);
  }

  /**
   * Final outcome of a scheduled run that waited for approval (resume or expiry). Ignores runs
   * that no automation started, and automation runs already settled. Expiry counts as a failure.
   */
  async settleRun(outcome: RunOutcome): Promise<void> {
    if (!outcome.runId || outcome.status === "waiting_approval") return;
    const row = await this.store.automationRuns.byRunId(outcome.runId);
    if (!row || row.status !== "waiting_approval") return;
    await this.settle(row.automationId, row.claimKey, outcome);
  }

  /**
   * Settles automation runs left open by a crash. Call it at boot, after the sweep and the approval
   * expiry, before `start()`. Returns how many were settled.
   * - `waiting_approval` rows whose bot run already ended (swept by the boot sweep, or a crash
   *   between a run's end and `settleRun`): settled with that run's outcome, and delivered.
   * - `claimed` rows (slot or event): one process runs them, so at boot each one is orphaned. Left
   *   open, an event claim would keep its hook busy (429) forever. Closed as `error` with an
   *   `automation_error` row, not counted as a failure and not delivered: before the store held
   *   the busy state, an interrupted run never reached `settle` either.
   */
  async settleOrphans(): Promise<number> {
    let n = 0;
    for (const row of await this.store.automationRuns.listByStatus("claimed")) {
      const a = await this.store.automations.get(row.automationId);
      const at = this.now();
      const { settled } = await this.store.atomic.settleAutomationRun(row.claimKey, "error", row.runId ?? null,
        { automationId: row.automationId, ok: false, at, maxFailures: null, countFailure: false },
        [draft({ botId: a?.botId ?? null, runId: row.runId ?? null, kind: "automation_error",
          args: { automationId: row.automationId }, reason: "interrupted by restart" })]);
      if (settled) n++;
    }
    for (const row of await this.store.automationRuns.listByStatus("waiting_approval")) {
      const run = row.runId ? await this.store.runs.get(row.runId) : undefined;
      if (!run || (run.status !== "ok" && run.status !== "error" && run.status !== "expired")) continue;
      if (await this.settle(row.automationId, row.claimKey, { runId: run.id, status: run.status, reply: run.error ?? undefined })) n++;
    }
    return n;
  }

  /**
   * Records one outcome in one store transaction (the automation_runs row, the failure counter and
   * the limit, with its `automation_disabled` row), then delivers the webhook. Returns false, and
   * delivers nothing, when another writer already settled the row.
   */
  private async settle(automationId: string, key: string, outcome: RunOutcome): Promise<boolean> {
    const { settled, automation } = await this.store.atomic.settleAutomationRun(
      key, outcome.status, outcome.runId || null,
      { automationId, ok: outcome.status === "ok", at: this.now(), maxFailures: this.maxFailures }, [],
    );
    if (!settled) return false;
    if (automation) await this.deliver(automation, outcome); // deleted meanwhile: nothing to deliver to
    return true;
  }

  /** Webhook delivery is best effort: it never changes the run's status. */
  private async deliver(a: Automation, outcome: RunOutcome): Promise<void> {
    const d = a.delivery as { mode?: string; url?: string } | undefined;
    if (d?.mode !== "webhook" || !d.url) return;
    // A bot that found nothing to report answers exactly NO_REPLY: record the silence, post nothing.
    if (outcome.status === "ok" && outcome.reply?.trim() === "NO_REPLY") {
      await this.store.audit.append({
        ts: new Date(this.now()).toISOString(), botId: a.botId, runId: outcome.runId || null, actor: "scheduler",
        initiator: "scheduled", kind: "automation_delivery", args: { automationId: a.id },
        decision: "suppressed", reason: "NO_REPLY",
      });
      return;
    }
    try {
      const { url, address } = await resolveWebhookTarget(d.url, this.webhook);
      // Mask last: the reply may be a raw runner error message.
      // The global list plus the bot's grant secrets (a value the cache has not loaded yet).
      const secrets = [...new Set([
        ...this.secretCache.list(), ...await secretsForCaps(this.store, await this.store.grants.list(a.botId) as Capability[]),
      ])];
      const body = maskSecrets(
        { automationId: a.id, runId: outcome.runId, status: outcome.status, reply: outcome.reply }, secrets,
      );
      const json = JSON.stringify(body);
      const status = this.fetchFn
        ? (await this.fetchFn(url, {
          method: "POST", headers: { "content-type": "application/json" }, body: json,
          redirect: "manual", signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
        })).status
        // Connected to the address just checked: no second DNS answer between check and connection.
        : (await pinnedFetch({
          url, address, method: "POST", headers: { "content-type": "application/json" },
          body: Buffer.from(json), timeoutMs: WEBHOOK_TIMEOUT_MS,
        })).status;
      if (status >= 300 && status < 400) throw new Error(`webhook redirected (${status}); redirects are not followed`);
      if (status < 200 || status >= 300) throw new Error(`webhook answered ${status}`);
    } catch (err) {
      await this.store.audit.append({
        ts: new Date(this.now()).toISOString(), botId: a.botId, runId: outcome.runId || null, actor: "scheduler",
        initiator: "scheduled", kind: "automation_delivery", args: { automationId: a.id },
        decision: "failed", reason: (err as Error).message,
      });
    }
  }

  /**
   * Starts one run of an `event` automation (item 5). The caller (`inbound.ts`) has already checked
   * the signature; `payload` is already masked and capped. `receiveEvent` takes the replay key and
   * writes `event_received` and the automation_runs row in one transaction before the run starts,
   * then the run goes through the slot path: toolsAllow narrowing and `settle` (failure counter,
   * auto-disable, delivery).
   *
   * Answers `busy`, and writes nothing, when the automation is gone, disabled, not an event
   * automation, or already has an event run `claimed` in the store (one run per automation, no
   * queue). Answers `replayed`, and writes nothing, when the replay key is still live. Nothing is
   * awaited after `receiveEvent`: the replay key is burned only when the run was started.
   */
  async triggerEvent(
    automationId: string, payload: string, meta: Record<string, unknown>, replay: { key: string; expiresAt: number },
  ): Promise<TriggerResult> {
    const a = await this.store.automations.get(automationId);
    if (!a || !a.enabled || (a.schedule as Schedule | null)?.kind !== "event") return { busy: true };
    const runId = randomUUID();
    const at = this.now();
    const got = await this.store.atomic.receiveEvent(a.id, runId, at, replay,
      draft({ botId: a.botId, runId, kind: "event_received", args: { ...meta, automationId: a.id } }));
    if (!("key" in got)) return got;
    const { key } = got;
    const p = this.withSlot(async () => {
      // Re-read right before running, as `execute` does: the row may have changed while waiting.
      const cur = await this.store.automations.get(a.id);
      if (!cur || !cur.enabled) {
        await this.store.atomic.skipSlots(a.id, draft({
          botId: a.botId, kind: "automation_skip", args: { automationId: a.id, count: 1, slots: [at] }, reason: cur ? "disabled" : "deleted",
        }), this.now(), key);
        return;
      }
      let outcome: RunOutcome;
      try {
        outcome = await this.runner.run(cur.botId, {
          message: eventMessage(cur.message, payload),
          runId,
          session: cur.session as "main" | "isolated",
          initiator: "scheduled",
          // R14: an empty list means "no narrowing", not "no tools".
          toolsAllow: cur.toolsAllow.length ? (cur.toolsAllow as Capability[]) : undefined,
        });
      } catch (err) {
        outcome = { runId, status: "error", reply: (err as Error).message };
      }
      await this.settle(cur.id, key, outcome);
    }).catch(async (err) => {
      // Never leave the claim as `claimed` with no run: close it so the row tells the truth (and the
      // automation is not busy forever). The error row goes with the close; when the row was already
      // settled (or the close failed), it is written on its own.
      let closed = false;
      try {
        closed = await this.store.atomic.finishAutomationRun(key, "error", runId, errorDraft(a.botId, a.id, err), this.now());
      } catch { /* the audit row below still records it */ }
      if (!closed) await this.auditError(a.botId, a.id, err);
    });
    this.inflight.add(p);
    void p.then(() => this.inflight.delete(p));
    return { runId };
  }
}

/**
 * Routes runs that end after waiting for approval (resume, expiry) back to the scheduler, so their
 * automation records the final outcome, counts failures and delivers its webhook.
 */
export function wireAutomationOutcomes(runner: BotRunner, scheduler: Scheduler): void {
  runner.onRunFinished((outcome) => scheduler.settleRun(outcome));
}
