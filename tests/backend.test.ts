import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openBackend } from "../src/backend/backend.ts";
import { PROCESS_LOCK } from "../src/backend/postgres.ts";
import { exitOnLockLost } from "../src/main.ts";
import { loadConfig } from "../src/config/env.ts";
import { MemoryCoordination } from "../src/coordination/memory.ts";
import { migratePostgres } from "../src/store/postgres/migrate.ts";
import { APP_ROLE, postgresSkipReason, startPostgres, type TestPostgres } from "./helpers/postgres.ts";

const LOCK_MESSAGE = "Outra réplica do deepbots já usa este banco. Até a separação entre API e worker, rode uma réplica só.";

describe("backend", () => {
  it("sqlite backend accepts only the all role", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepbots-backend-"));
    const backend = await openBackend(loadConfig({ DEEPBOTS_DATA_DIR: dir }));
    try {
      expect(backend.kind).toBe("sqlite");
      expect([...backend.roles]).toEqual(["all"]);
      await expect(backend.assertReady()).resolves.toBeUndefined();
      expect(backend.store()).toBe(backend.store());
    } finally {
      await backend.close();
    }
  });

});

const pgSkip = await postgresSkipReason();

describe.skipIf(!!pgSkip)(`postgres backend${pgSkip ? ` (skipped: ${pgSkip})` : ""}`, () => {
  let pgc: TestPostgres;

  beforeAll(async () => {
    pgc = await startPostgres();
    await migratePostgres(pgc.migrateUrl, APP_ROLE);
  }, 180_000);
  afterAll(async () => {
    await pgc?.stop();
  });

  it("a lost lock connection calls onLockLost once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepbots-backend-"));
    const cfg = loadConfig({ DEEPBOTS_DATA_DIR: dir, DEEPBOTS_DATABASE_URL: pgc.url });
    const lost = vi.fn();
    const backend = await openBackend(cfg, { onLockLost: lost });
    const killer = new pg.Client({ connectionString: pgc.url });
    try {
      await backend.assertReady();
      await killer.connect();
      // The app role may terminate its own sessions: end the one that holds the process lock.
      const { rows } = await killer.query(
        `SELECT pg_terminate_backend(pid) AS ok FROM pg_locks
          WHERE locktype = 'advisory' AND granted AND ((classid::bigint << 32) | objid::bigint) = $1`, [PROCESS_LOCK]);
      expect(rows).toEqual([{ ok: true }]);
      await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      await new Promise((r) => setTimeout(r, 100));
      expect(lost).toHaveBeenCalledTimes(1);
    } finally {
      await killer.end();
      await backend.close();
    }
    // A close is not a loss.
    const quiet = vi.fn();
    const again = await openBackend(cfg, { onLockLost: quiet });
    await again.assertReady();
    await again.close();
    expect(quiet).not.toHaveBeenCalled();
  });

  it("a failed or hung lock probe calls onLockLost once; probes stop at close", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepbots-backend-"));
    const cfg = loadConfig({ DEEPBOTS_DATA_DIR: dir, DEEPBOTS_DATABASE_URL: pgc.url });
    const settle = () => new Promise((r) => setTimeout(r, 200));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // A probe that fails: the session may be gone without any 'end' or 'error' event.
      let fail = false;
      const lost = vi.fn();
      const failing = await openBackend(cfg, {
        onLockLost: lost,
        lockProbe: { intervalMs: 20, query: async () => { if (fail) throw new Error("probe failed"); } },
      });
      try {
        await failing.assertReady();
        await settle();
        expect(lost).not.toHaveBeenCalled();
        fail = true;
        await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1), { timeout: 2_000 });
        await settle();
        expect(lost).toHaveBeenCalledTimes(1);
      } finally {
        await failing.close();
      }
      // A probe that never answers (a silent drop): its timeout counts as a loss.
      const hungLost = vi.fn();
      const hung = await openBackend(cfg, {
        onLockLost: hungLost,
        lockProbe: { intervalMs: 20, timeoutMs: 50, query: () => new Promise(() => undefined) },
      });
      try {
        await hung.assertReady();
        await vi.waitFor(() => expect(hungLost).toHaveBeenCalledTimes(1), { timeout: 2_000 });
        await settle();
        expect(hungLost).toHaveBeenCalledTimes(1);
      } finally {
        await hung.close();
      }
      // The real probe on a live session, then close: no loss, and no probe after close.
      const quiet = vi.fn();
      let probes = 0;
      const live = await openBackend(cfg, {
        onLockLost: quiet,
        lockProbe: { intervalMs: 20, query: async (c) => { probes++; await c.query("SELECT 1"); } },
      });
      await live.assertReady();
      await settle();
      expect(probes).toBeGreaterThan(0);
      await live.close();
      const after = probes;
      await settle();
      expect(probes).toBe(after);
      expect(quiet).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("a second all process on the same Postgres refuses to start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepbots-backend-"));
    const cfg = loadConfig({ DEEPBOTS_DATA_DIR: dir, DEEPBOTS_DATABASE_URL: pgc.url });
    const first = await openBackend(cfg);
    const second = await openBackend(cfg);
    try {
      expect(first.kind).toBe("postgres");
      expect([...first.roles]).toEqual(["all"]);
      await first.assertReady();
      await expect(second.assertReady()).rejects.toThrow(LOCK_MESSAGE);
      // The lock goes with close: a new process starts.
      await first.close();
      const third = await openBackend(cfg);
      try {
        await expect(third.assertReady()).resolves.toBeUndefined();
      } finally {
        await third.close();
      }
    } finally {
      await first.close();
      await second.close();
    }
  });
});

describe("exitOnLockLost", () => {
  it("exits with code 1 at once, without waiting on any drain", () => {
    const exit = vi.fn();
    const logs: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((s: string) => { logs.push(s); });
    try {
      exitOnLockLost(exit)();
    } finally {
      spy.mockRestore();
    }
    // Synchronous: no await, so no scheduler stop, server close or run drain can come first.
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(logs).toHaveLength(1);
  });
});

describe("MemoryCoordination", () => {
  it("thread lock runs one function at a time per thread", async () => {
    const c = new MemoryCoordination({ replicaId: "r1" });
    const log: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const first = c.withThreadLock("t", async () => { log.push("a:start"); await held; log.push("a:end"); });
    const second = c.withThreadLock("t", async () => { log.push("b:start"); });
    const other = c.withThreadLock("u", async () => { log.push("u:start"); });
    await other;
    expect(log).toEqual(["a:start", "u:start"]);
    release();
    await Promise.all([first, second]);
    expect(log).toEqual(["a:start", "u:start", "a:end", "b:start"]);
  });

  it("a throw releases the thread lock", async () => {
    const c = new MemoryCoordination({ replicaId: "r1" });
    await expect(c.withThreadLock("t", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(c.withThreadLock("t", async (fence) => fence.replicaId)).resolves.toBe("r1");
  });

  it("takeRate counts per key inside a window and restarts after it", async () => {
    const clock = { t: 0 };
    const c = new MemoryCoordination({ replicaId: "r1", now: () => clock.t });
    expect((await c.takeRate("k", 1000)).count).toBe(1);
    expect((await c.takeRate("k", 1000)).count).toBe(2);
    expect((await c.takeRate("j", 1000)).count).toBe(1);
    clock.t = 1000;
    expect((await c.takeRate("k", 1000)).count).toBe(1);
  });
});
