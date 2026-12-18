import { randomUUID } from "node:crypto";
import { Command } from "@langchain/langgraph";
import { SpanStatusCode } from "@opentelemetry/api";
import { effectiveCapabilities, type Capability } from "../policy/capabilities.ts";
import { maskSecrets } from "../policy/mask.ts";
import type { AuditDraft } from "../store/port.ts";
import type { AuditEntry, Bot } from "../store/types.ts";
import { withBotContext } from "../telemetry/otel.ts";
import { GenAiCallbackHandler, type GenAiTotals } from "../telemetry/genai.ts";
import { safeText, truncate, TEXT_MAX } from "../telemetry/text.ts";
import { buildBotAgent, globalSecrets, liveSecrets, mcpToolsOfStore, secretsForCaps, type BuiltAgent, type FactoryDeps } from "./factory.ts";

export const APPROVAL_TTL_MS = 24 * 3600_000;

export type Initiator = AuditEntry["initiator"];
export type RunInput = {
  message: string;
  threadId?: string;
  session?: "main" | "isolated";
  initiator: Initiator;
  toolsAllow?: Capability[];
  /** Run id chosen by the caller (the async API returns it before the run ends). Default: a new UUID. */
  runId?: string;
};
export type RunFinishedListener = (outcome: RunOutcome) => void | Promise<void>;
export type RunOutcome = {
  runId: string;
  status: "ok" | "error" | "waiting_approval" | "expired";
  reply?: string;
  approvalId?: string;
};

/** What the runner persists in the `run_start` audit row, so a resume after restart rebuilds the same agent. */
type RunStartArgs = {
  threadId: string; session: "main" | "isolated"; toolsAllow: Capability[] | null; resume?: string;
  /** Operator message, masked and cut to 8 KiB. Only on a fresh run. */
  message?: string;
};

/** Sums of one run segment, stored as the `run_end` args. */
export type RunMetrics = {
  inputTokens: number; outputTokens: number; costUsd: number | null;
  llmCalls: number; toolCalls: number; durationMs: number; model: string | null;
};

const MESSAGE_MAX = 8 * 1024;
const noMetrics = (durationMs = 0): RunMetrics =>
  ({ inputTokens: 0, outputTokens: 0, costUsd: null, llmCalls: 0, toolCalls: 0, durationMs, model: null });

type Segment = {
  botId: string;
  bot?: Bot;
  runId: string;
  threadId: string;
  initiator: Initiator;
  toolsAllow?: Capability[];
  payload: unknown;
  /** Operator message of a fresh run (masked in span attributes). */
  message?: string;
};

const actorOf = (i: Initiator): AuditEntry["actor"] =>
  i === "architect" ? "architect" : i === "scheduled" ? "scheduler" : "operator";

const replyText = (result: any): string => {
  const c = result?.messages?.at?.(-1)?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p: any) => (typeof p === "string" ? p : p?.text ?? "")).join("");
  return "";
};

/**
 * Single entry point for running bots (API, scheduler, architect). Each run computes the
 * effective capabilities, builds a fresh agent, and is serialized with any other run on the
 * same thread. Human approvals pause the run in the SQLite checkpointer, so `resume` works
 * from a new process.
 */
export class BotRunner {
  private readonly listeners: RunFinishedListener[] = [];

  constructor(private readonly deps: FactoryDeps) {}

  async run(botId: string, input: RunInput): Promise<RunOutcome> {
    const custom = this.deps.customBuilders?.has(botId);
    const bot = custom ? undefined : await this.deps.store.bots.get(botId);
    if (!custom && !bot) throw new Error(`bot ${botId} not found`);
    const runId = input.runId ?? randomUUID();
    const session = input.session ?? "main";
    const threadId = input.threadId ?? (session === "isolated" ? `bot:${botId}:${runId}` : `bot:${botId}:main`);
    // A thread holds a bot's history; never let one bot load another's.
    if (!threadId.startsWith(`bot:${botId}:`) || threadId.length === `bot:${botId}:`.length) {
      throw new Error(`thread ${threadId} does not belong to bot ${botId}`);
    }

    return this.onThread(threadId, async () => {
      const { store } = this.deps;
      const waiting = await store.runs.waitingOnThread(threadId);
      let secrets = globalSecrets(this.deps);
      try {
        secrets = [...secrets, ...await secretsForCaps(store, await store.grants.list(botId), this.deps.env)];
      } catch { /* segment masks again */ }
      const args: RunStartArgs = {
        threadId, session, toolsAllow: input.toolsAllow ?? null, message: safeText(input.message, secrets, MESSAGE_MAX),
      };
      await store.atomic.startRun(
        { id: runId, botId, threadId, initiator: input.initiator },
        this.draft(botId, runId, input.initiator, { kind: "run_start", args }),
      );
      if (waiting.length) {
        const reply = `thread ${threadId} has a pending approval (run ${waiting[0]!.id}); decide it first`;
        await store.atomic.finishRun(runId, "error", reply,
          this.draft(botId, runId, input.initiator, { kind: "run_end", decision: "error", reason: reply, args: noMetrics() }));
        return { runId, status: "error", reply };
      }
      return this.segment({
        botId, bot, runId, threadId, initiator: input.initiator, toolsAllow: input.toolsAllow,
        payload: { messages: [{ role: "user", content: input.message }] }, message: input.message,
      });
    });
  }

  async resume(approvalId: string, decision: "approve" | "reject", by: string): Promise<RunOutcome> {
    const { store } = this.deps;
    const first = await store.approvals.get(approvalId);
    if (!first) throw new Error(`approval ${approvalId} not found`);
    const run = await store.runs.get(first.runId);
    if (!run) throw new Error(`run ${first.runId} not found`);

    return this.onThread(run.threadId, async () => {
      const current = (await store.approvals.get(approvalId))!;
      if (current.status === "expired") return { runId: run.id, status: "expired", approvalId };
      const initiator = run.initiator as Initiator;
      const custom = this.deps.customBuilders?.has(run.botId);
      const bot = custom ? undefined : await store.bots.get(run.botId);
      const started = await store.audit.runStartArgs(run.id) as RunStartArgs | undefined;
      const args: RunStartArgs = {
        threadId: run.threadId, session: started?.session ?? "main", toolsAllow: started?.toolsAllow ?? null, resume: approvalId,
      };
      // Atomic: a crash can never leave a decided approval on a run still `waiting_approval`. A lost
      // race (another decision or the expiry won) rejects with NotPendingError and writes nothing.
      await store.atomic.decideAndResume(approvalId, decision === "approve" ? "approved" : "rejected", by, {
        decision: this.draft(run.botId, run.id, initiator, { kind: "approval", tool: current.tool, decision, reason: `by ${by}` }, "operator"),
        runStart: this.draft(run.botId, run.id, initiator, { kind: "run_start", args }),
      });
      if (!custom && !bot) {
        const reply = `bot ${run.botId} not found`;
        await store.atomic.finishRun(run.id, "error", reply,
          this.draft(run.botId, run.id, initiator, { kind: "run_end", decision: "error", reason: reply, args: noMetrics() }));
        return this.finished({ runId: run.id, status: "error", reply });
      }
      // HITL wants one decision per action request of the interrupt, in order.
      const count = Math.max(1, current.tool.split(",").length);
      return this.finished(await this.segment({
        botId: run.botId, bot, runId: run.id, threadId: run.threadId, initiator,
        toolsAllow: started?.toolsAllow ?? undefined,
        payload: new Command({ resume: { decisions: Array.from({ length: count }, () => ({ type: decision })) } }),
      }));
    });
  }

  /**
   * Registers a callback for runs that reach a terminal status (`ok`, `error`, `expired`) after a
   * resume or an approval expiry. A fresh run's outcome is returned to its caller instead, so the
   * callback never sees it. The scheduler uses this to settle automation runs that waited for approval.
   */
  onRunFinished(cb: RunFinishedListener): void {
    this.listeners.push(cb);
  }

  /** Calls the listeners for a terminal outcome (after its writes committed); listener errors never fail the run. */
  private async finished(outcome: RunOutcome): Promise<RunOutcome> {
    if (outcome.status === "waiting_approval") return outcome;
    for (const cb of this.listeners) {
      try { await cb(outcome); } catch { /* the run's own outcome stands */ }
    }
    return outcome;
  }

  /** Expires approvals pending for more than 24 h at `now`; their runs become `expired`. */
  async expireApprovals(now: number = Date.now()): Promise<number> {
    // Atomic per approval: one is never marked expired while its run still waits. An approval
    // decided meanwhile is skipped and is not in the returned list.
    const cutoff = new Date(now - APPROVAL_TTL_MS).toISOString();
    const expired = await this.deps.store.atomic.expireAndFinishRuns(cutoff, (a, run) => {
      const initiator = (run?.initiator ?? "manual") as Initiator;
      return [
        this.draft(a.botId, a.runId, initiator, { kind: "approval", tool: a.tool, decision: "expired", reason: "approval expired" }, "operator"),
        this.draft(a.botId, a.runId, initiator, { kind: "run_end", decision: "expired" }),
      ];
    });
    const seen = new Set<string>();
    for (const a of expired) {
      if (seen.has(a.runId)) continue;
      seen.add(a.runId);
      await this.finished({ runId: a.runId, status: "expired", approvalId: a.id });
    }
    return expired.length;
  }

  /** Serializes work per thread; a failed run never blocks the next one. */
  /**
   * Serializes runs on one thread through `deps.coordination`, shared by every BotRunner of the
   * process (API, scheduler, architect). Phase 1 ignores the fence.
   */
  private onThread<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    return this.deps.coordination.withThreadLock(threadId, () => fn());
  }

  /** An audit row for an atomic store op (the store stamps `ts`). */
  private draft(
    botId: string, runId: string, initiator: Initiator,
    e: Pick<AuditEntry, "kind" | "tool" | "args" | "decision" | "reason">, actor: AuditEntry["actor"] = actorOf(initiator),
  ): AuditDraft {
    return { botId, runId, actor, initiator, ...e };
  }

  /** One invoke of the agent (a fresh run or a resume), inside the bot context and an `invoke_agent` span. */
  private segment(s: Segment): Promise<RunOutcome> {
    const { store, tracer } = this.deps;
    const name = s.bot?.name ?? s.botId;
    return withBotContext(s.botId, s.runId, () =>
      tracer.startActiveSpan(`invoke_agent ${name}`, async (span): Promise<RunOutcome> => {
        span.setAttributes({
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.agent.name": name,
          "bot.id": s.botId,
          "deepbots.run_id": s.runId,
          "deepbots.initiator": s.initiator,
        });
        let built: BuiltAgent | undefined;
        // Global secrets first: they cover the architect and any error before the grant lookup.
        let secrets = globalSecrets(this.deps);
        // Read through the cache: a token an OAuth refresh remembers mid-run is masked at once.
        const live = () => liveSecrets(secrets, this.deps);
        const mask = <T>(v: T): T => maskSecrets(v, live()) as T;
        const startedAt = Date.now();
        const genai = new GenAiCallbackHandler({ secrets: live });
        let reply: string | undefined;
        let mark: string | undefined;
        let countFailed = false;
        // Never rejects: a failed tool call count must not keep finishRun (and its run_end row) from running.
        const metrics = (): Promise<RunMetrics> => this.metrics(s.runId, mark, startedAt, genai.totals(), (err) => {
          if (countFailed) return;
          countFailed = true;
          console.error(`deepbots: a contagem de tool calls da run ${s.runId} falhou: ${mask((err as Error)?.message ?? String(err))}`);
        });
        try {
          mark = await store.audit.runMark();
          // Secrets of the stored grant are known before the build, so a build error (also from a
          // custom builder, or effectiveCapabilities) is masked in runs.error, the audit and the span.
          secrets = [...new Set([...secrets, ...await secretsForCaps(store, await store.grants.list(s.botId), this.deps.env)])];
          built = await this.build(s);
          secrets = [...new Set([...secrets, ...(built.secrets ?? [])])];
          const result = await built.agent.invoke(s.payload, {
            configurable: { thread_id: s.threadId },
            callbacks: [genai],
          });

          const interrupts: any[] = result?.__interrupt__ ?? [];
          if (interrupts.length) {
            const requests: Array<{ name: string; args: unknown }> = interrupts.flatMap((i) => i?.value?.actionRequests ?? []);
            const tool = requests.map((r) => r.name).join(",") || "unknown";
            const args = mask(requests.length === 1 ? requests[0]!.args : requests.map((r) => r.args));
            // Atomic: a waiting run always has its pending approval (the boot sweep relies on it).
            // The store puts the new approval id in both rows' `reason`.
            const approval = await store.atomic.pauseForApproval(s.runId, { botId: s.botId, tool, args }, {
              requested: this.draft(s.botId, s.runId, s.initiator, { kind: "approval", tool, args, decision: "requested" }),
              runEnd: this.draft(s.botId, s.runId, s.initiator, { kind: "run_end", decision: "waiting_approval", args: await metrics() }),
            });
            if (!approval) {
              // Closed meanwhile (swept by another pass): its run_end is already written, nothing waits.
              const msg = "a run foi encerrada enquanto pedia aprovação";
              span.setAttribute("deepbots.run_status", "error");
              return { runId: s.runId, status: "error", reply: msg };
            }
            span.setAttribute("deepbots.run_status", "waiting_approval");
            return { runId: s.runId, status: "waiting_approval", approvalId: approval.id };
          }

          reply = mask(replyText(result));
          // `false` (the run was already closed by someone else) writes nothing; the outcome stands.
          await store.atomic.finishRun(s.runId, "ok", null,
            this.draft(s.botId, s.runId, s.initiator, { kind: "run_end", decision: "ok", reason: truncate(reply, TEXT_MAX), args: await metrics() }));
          span.setAttribute("deepbots.run_status", "ok");
          return { runId: s.runId, status: "ok", reply };
        } catch (err) {
          const msg = mask((err as Error)?.message ?? String(err));
          span.setStatus({ code: SpanStatusCode.ERROR, message: msg.slice(0, 200) });
          span.setAttribute("deepbots.run_status", "error");
          try {
            await store.atomic.finishRun(s.runId, "error", msg,
              this.draft(s.botId, s.runId, s.initiator, { kind: "run_end", decision: "error", reason: msg.slice(0, 2000), args: await metrics() }));
          } catch { /* the outcome is still reported */ }
          return { runId: s.runId, status: "error", reply: msg };
        } finally {
          await built?.close().catch(() => {});
          try {
            const m = await metrics();
            if (s.message !== undefined) {
              span.setAttribute("gen_ai.input.messages", safeText([{ role: "user", parts: [{ type: "text", content: s.message }] }], live()));
            }
            if (reply !== undefined) {
              span.setAttribute("gen_ai.output.messages", safeText([{ role: "assistant", parts: [{ type: "text", content: reply }] }], live()));
            }
            span.setAttributes({
              "gen_ai.usage.input_tokens": m.inputTokens,
              "gen_ai.usage.output_tokens": m.outputTokens,
              "deepbots.llm_calls": m.llmCalls,
              "deepbots.tool_calls": m.toolCalls,
            });
            if (m.costUsd != null) span.setAttribute("gen_ai.usage.cost", m.costUsd);
          } catch { /* span attributes are best effort */ }
          span.end();
        }
      }),
    );
  }

  /**
   * Segment sums: LLM usage from the handler, tool calls from the `tool_call` audit rows written
   * since `mark`. No mark (its read failed), or a failed count (reported to `onCountError`), counts
   * no tool calls; the LLM totals and the duration stand.
   */
  private async metrics(
    runId: string, mark: string | undefined, startedAt: number, t: GenAiTotals, onCountError: (err: unknown) => void,
  ): Promise<RunMetrics> {
    let toolCalls = 0;
    if (mark !== undefined) {
      try {
        toolCalls = await this.deps.store.audit.toolCallsSince(runId, mark);
      } catch (err) {
        onCountError(err);
      }
    }
    return {
      inputTokens: t.inputTokens, outputTokens: t.outputTokens, costUsd: t.costUsd, llmCalls: t.llmCalls,
      toolCalls, durationMs: Date.now() - startedAt, model: t.model,
    };
  }

  private async build(s: Segment): Promise<BuiltAgent> {
    const custom = this.deps.customBuilders?.get(s.botId);
    if (custom) return custom({ runId: s.runId, initiator: s.initiator, threadId: s.threadId });
    const { store } = this.deps;
    const grant = await store.grants.list(s.botId);
    const globalDeny = await store.globalPolicy.denies();
    const caps = effectiveCapabilities({
      grant, toolsAllow: s.toolsAllow, globalDeny, mcpToolsOf: await mcpToolsOfStore(store, [...grant, ...(s.toolsAllow ?? []), ...globalDeny]),
    });
    return buildBotAgent(this.deps, { bot: s.bot!, caps, runId: s.runId, initiator: s.initiator, grant });
  }
}
