import { Cron } from "croner";
import { SECRET_REF } from "../config/env.ts";

/**
 * When an automation fires. `event` never fires on time: only a signed `POST /hooks/:automationId`
 * starts it (see `inbound.ts`). `secretRef` names the HMAC secret, scoped to `hook:<automationId>`.
 */
export type Schedule =
  | { kind: "at"; at: string }
  | { kind: "every"; everyMs: number }
  | { kind: "cron"; expr: string; tz: string }
  | { kind: "event"; source: string; secretRef?: string };

/** Event sources the inbound route accepts. */
export const EVENT_SOURCES = ["webhook"] as const;

export const MIN_INTERVAL_MS = 60_000;
/** Runs sampled to check that a cron pattern never fires twice in one minute. */
const CRON_SAMPLE = 10;

function cronOf(expr: string, tz: string): Cron {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw new Error(`invalid timezone: ${JSON.stringify(tz)}`);
  }
  try {
    return new Cron(expr, { timezone: tz, paused: true });
  } catch (err) {
    throw new Error(`invalid cron expression ${JSON.stringify(expr)}: ${(err as Error).message}`);
  }
}

/** Throws when `s` is malformed, fires more often than once per minute, or is in the past at `now`. */
export function validateSchedule(s: Schedule, now: number = Date.now()): void {
  switch (s?.kind) {
    case "at": {
      const t = typeof s.at === "string" ? Date.parse(s.at) : NaN;
      if (Number.isNaN(t)) throw new Error(`invalid date: ${JSON.stringify(s.at)}`);
      if (t <= now) throw new Error(`date is in the past: ${s.at}`);
      return;
    }
    case "every":
      if (!Number.isInteger(s.everyMs)) throw new Error("everyMs must be an integer");
      if (s.everyMs < MIN_INTERVAL_MS) throw new Error(`everyMs must be at least ${MIN_INTERVAL_MS}`);
      return;
    case "cron": {
      if (typeof s.expr !== "string" || typeof s.tz !== "string") throw new Error("cron needs expr and tz");
      const runs = cronOf(s.expr, s.tz).nextRuns(CRON_SAMPLE, new Date(now));
      if (!runs.length) throw new Error(`cron expression never fires: ${s.expr}`);
      for (let i = 1; i < runs.length; i++) {
        if (runs[i]!.getTime() - runs[i - 1]!.getTime() < MIN_INTERVAL_MS) {
          throw new Error(`cron fires more than once per minute: ${s.expr}`);
        }
      }
      return;
    }
    case "event":
      if (!(EVENT_SOURCES as readonly string[]).includes(s.source)) {
        throw new Error(`event source must be one of ${EVENT_SOURCES.join(", ")}, got ${JSON.stringify(s.source)}`);
      }
      if (typeof s.secretRef !== "string" || !SECRET_REF.test(s.secretRef)) {
        throw new Error("event schedule needs secretRef: secret:<NAME>, never the secret value");
      }
      return;
    default:
      throw new Error(`unknown schedule kind: ${JSON.stringify((s as { kind?: unknown })?.kind)}`);
  }
}

/** Next fire time strictly after `after` (epoch ms), or null when there is none. */
export function nextRunAt(s: Schedule, after: number): number | null {
  switch (s.kind) {
    case "at": {
      const t = Date.parse(s.at);
      return Number.isNaN(t) || t <= after ? null : t;
    }
    case "every":
      return after + s.everyMs;
    case "cron":
      return cronOf(s.expr, s.tz).nextRun(new Date(after))?.getTime() ?? null;
    case "event":
      return null;
  }
}
