import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openBackend } from "../../src/backend/backend.ts";
import { loadConfig, runtimeEnv } from "../../src/config/env.ts";
import { compose, type Composition } from "../../src/main.ts";
import { migratePostgres } from "../../src/store/postgres/migrate.ts";
import type { AuditEntry } from "../../src/store/types.ts";
import { freePort, ModelRouter } from "../helpers/e2e.ts";
import { APP_ROLE, postgresSkipReason, startPostgres, type TestPostgres } from "../helpers/postgres.ts";

/**
 * Acceptance of phase 1 on Postgres: the real composition over a migrated database, with only the
 * model scripted. A run parks on an approval, the process goes away, a new one (same database,
 * same data dir) resumes it, and the audit feed shows the run ending `ok`.
 */

const skip = await postgresSkipReason();
if (skip) console.warn(`[e2e] postgres suite skipped: ${skip}`);

describe.runIf(!skip)("e2e on Postgres", () => {
  let pgc: TestPostgres;
  const models = new ModelRouter();
  const open: Composition[] = [];

  beforeAll(async () => {
    pgc = await startPostgres();
    await migratePostgres(pgc.migrateUrl, APP_ROLE);
  }, 180_000);
  afterAll(async () => {
    await Promise.all(open.splice(0).map((c) => c.backend.close()));
    await pgc?.stop();
  });

  /** As `main` does it: open the backend, check it and take the process lock, then compose. */
  async function start(env: NodeJS.ProcessEnv): Promise<Composition> {
    const cfg = loadConfig(env);
    const backend = await openBackend(cfg);
    try {
      await backend.assertReady();
    } catch (e) {
      await backend.close();
      throw e;
    }
    const c = await compose(cfg, env, { backend, model: models.factory, exporter: new InMemorySpanExporter() });
    open.push(c);
    return c;
  }

  async function stop(c: Composition): Promise<void> {
    await c.telemetry.shutdown();
    await c.backend.close();
    open.splice(open.indexOf(c), 1);
  }

  it("a run parked on an approval resumes in a new process and the feed shows its run_end ok", async () => {
    const env: NodeJS.ProcessEnv = {
      DEEPBOTS_DATA_DIR: mkdtempSync(join(tmpdir(), "deepbots-pg-e2e-")),
      DEEPBOTS_API_TOKEN: "e2e-operator-token",
      DEEPBOTS_MCP_PORT: String(await freePort()),
      DEEPBOTS_DATABASE_URL: pgc.url,
      MODEL_NAME: "scripted",
      ...(runtimeEnv().DOCKER_HOST ? { DOCKER_HOST: runtimeEnv().DOCKER_HOST } : {}),
    };

    const first = await start(env);
    expect(first.backend.kind).toBe("postgres");
    const bot = await first.store.bots.create({ name: "pg", purpose: "e2e", systemPrompt: "You are a test bot.", model: "pg" });
    await first.store.grants.add(bot.id, ["memory", "approval:memory_append"], "test");
    const head = await first.store.audit.feedHead();
    models.next("pg", [{ toolCalls: [{ name: "memory_append", args: { note: "remember me" } }] }]);
    const parked = await first.runner.run(bot.id, { message: "go", initiator: "manual" });
    expect(parked.status).toBe("waiting_approval");
    await stop(first);

    const second = await start(env);
    models.next("pg", [{ text: "done" }]);
    const resumed = await second.runner.resume(parked.approvalId!, "approve", "operator");
    expect(resumed).toMatchObject({ runId: parked.runId, status: "ok", reply: "done" });

    // Any write elsewhere in the cluster holds the horizon for a moment: read until the row shows.
    const ends: AuditEntry[] = [];
    let cursor = head;
    const deadline = Date.now() + 10_000;
    while (!ends.some((e) => e.decision === "ok") && Date.now() < deadline) {
      const page = await second.store.audit.feed(cursor, 500);
      ends.push(...page.entries.map((x) => x.entry).filter((e) => e.runId === parked.runId && e.kind === "run_end"));
      cursor = page.head;
      if (!page.entries.length) await new Promise((r) => setTimeout(r, 100));
    }
    expect(ends.map((e) => e.decision)).toEqual(["waiting_approval", "ok"]);
    await stop(second);
  }, 120_000);
});
