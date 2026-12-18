import { describe, expect, it } from "vitest";
import { nextRunAt, validateSchedule, type Schedule } from "../src/scheduler/schedule.ts";

const NOW = Date.parse("2026-12-16T12:00:00Z");

describe("validateSchedule", () => {
  it("every: accepts 60000 ms and more, rejects less and non-integers", () => {
    expect(() => validateSchedule({ kind: "every", everyMs: 60_000 }, NOW)).not.toThrow();
    expect(() => validateSchedule({ kind: "every", everyMs: 59_999 }, NOW)).toThrow(/60000/);
    expect(() => validateSchedule({ kind: "every", everyMs: 60_000.5 }, NOW)).toThrow();
  });

  it("cron: rejects patterns that fire more than once per minute", () => {
    expect(() => validateSchedule({ kind: "cron", expr: "*/5 * * * *", tz: "America/Sao_Paulo" }, NOW)).not.toThrow();
    expect(() => validateSchedule({ kind: "cron", expr: "0 * * * * *", tz: "UTC" }, NOW)).not.toThrow();
    expect(() => validateSchedule({ kind: "cron", expr: "* * * * * *", tz: "UTC" }, NOW)).toThrow(/minute/);
    expect(() => validateSchedule({ kind: "cron", expr: "0,30 * * * * *", tz: "UTC" }, NOW)).toThrow(/minute/);
  });

  it("cron: rejects a bad expression or timezone", () => {
    expect(() => validateSchedule({ kind: "cron", expr: "not a cron", tz: "UTC" }, NOW)).toThrow();
    expect(() => validateSchedule({ kind: "cron", expr: "*/5 * * * *", tz: "Mars/Olympus" }, NOW)).toThrow(/timezone/);
  });

  it("at: rejects an invalid or past date", () => {
    expect(() => validateSchedule({ kind: "at", at: "2026-12-17T09:00:00Z" }, NOW)).not.toThrow();
    expect(() => validateSchedule({ kind: "at", at: "2026-12-15T09:00:00Z" }, NOW)).toThrow(/past/);
    expect(() => validateSchedule({ kind: "at", at: "tomorrow" }, NOW)).toThrow(/date/);
  });

  it("event: needs source webhook and a secret ref", () => {
    expect(() => validateSchedule({ kind: "event", source: "webhook", secretRef: "secret:HOOK_KEY" }, NOW)).not.toThrow();
    expect(() => validateSchedule({ kind: "event", source: "github", secretRef: "secret:HOOK_KEY" }, NOW)).toThrow(/source/);
    expect(() => validateSchedule({ kind: "event", source: "webhook" }, NOW)).toThrow(/secretRef/);
    expect(() => validateSchedule({ kind: "event", source: "webhook", secretRef: "s3cr3t-value" }, NOW)).toThrow(/secretRef/);
  });

  it("rejects an unknown kind", () => {
    expect(() => validateSchedule({ kind: "weekly" } as unknown as Schedule, NOW)).toThrow();
  });
});

describe("nextRunAt", () => {
  it("computes the next slot per kind", () => {
    expect(nextRunAt({ kind: "at", at: "2026-12-17T09:00:00Z" }, NOW)).toBe(Date.parse("2026-12-17T09:00:00Z"));
    expect(nextRunAt({ kind: "at", at: "2026-12-15T09:00:00Z" }, NOW)).toBeNull();
    expect(nextRunAt({ kind: "every", everyMs: 60_000 }, NOW)).toBe(NOW + 60_000);
    expect(nextRunAt({ kind: "cron", expr: "0 9 * * *", tz: "America/Sao_Paulo" }, NOW)).toBe(Date.parse("2026-12-17T12:00:00Z"));
    expect(nextRunAt({ kind: "event", source: "x" }, NOW)).toBeNull();
  });
});
