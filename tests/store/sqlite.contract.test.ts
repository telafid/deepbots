import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS, openDb } from "../../src/store/sqlite/db.ts";
import { createSqliteStore } from "../../src/store/sqlite/store.ts";
import {
  execRaw, failAuditInserts, insertPendingSkill, rowsOf, schemaOf, tryMutateAudit,
} from "../../src/store/sqlite/testing.ts";
import { defineStoreContract } from "./contract.ts";

defineStoreContract("sqlite store", async () => {
  const db = openDb(":memory:");
  return {
    store: createSqliteStore(db),
    failAuditInserts: async (on) => {
      failAuditInserts(db, on);
    },
    tryMutateAudit: async () => tryMutateAudit(db),
    insertPendingSkill: async (botId, name) => insertPendingSkill(db, botId, name),
    close: async () => {
      db.close();
    },
  };
});

const migration = (version: string): string => {
  const m = MIGRATIONS.find((x) => x.version === version);
  if (!m) throw new Error(`no migration ${version}`);
  return m.sql;
};

/** A temp file path, removed after `fn`. */
function withFile(fn: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "deepbots-store-"));
  try {
    fn(join(dir, "db.sqlite"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Seeds a row in every table the legacy schema has, with raw SQL as an older build wrote them. */
const SEED = `
  INSERT INTO bots (id, name, purpose, system_prompt, model, created_at) VALUES ('b1', 'B', 'p', 's', 'm', '2026-01-01T00:00:00.000Z');
  INSERT INTO grants (bot_id, capability, granted_at, granted_by) VALUES ('b1', 'host.exec', '2026-01-01T00:00:00.000Z', 'operator');
  INSERT INTO automations (id, bot_id, owner, schedule_json, message, session, next_run_at) VALUES ('a1', 'b1', 'op', '{"every":"1m"}', 'hi', 'main', 120000);
  INSERT INTO automation_runs (id, automation_id, claim_key, scheduled_for, status) VALUES ('ar1', 'a1', 'a1:2', 120000, 'ok');
  INSERT INTO audit (ts, actor, initiator, kind) VALUES ('2026-01-01T00:00:00.000Z', 'operator', 'manual', 'grant');
`;

describe("sqlite migrations", () => {
  it("records each migration once; opening a file database twice re-applies nothing", () => {
    withFile((path) => {
      openDb(path).close();
      const db = openDb(path);
      expect((rowsOf(db, "schema_migrations") as { version: string }[]).map((r) => r.version)).toEqual(["001_init", "002_events", "003_mcp_oauth"]);
      const cols = (schemaOf(db).columns.automation_runs as { name: string }[]).map((c) => c.name);
      expect(cols.filter((c) => c === "kind")).toHaveLength(1);
      db.close();
    });
  });

  it("001_init stays idempotent: it re-runs on a database that predates schema_migrations", () => {
    expect(migration("001_init")).not.toMatch(/CREATE (TABLE|TRIGGER|UNIQUE INDEX|INDEX) (?!IF NOT EXISTS)/);
  });

  it("003 fills auth from auth_secret_ref on the servers a 002 database already holds", () => {
    withFile((path) => {
      const old = openDb(path);
      for (const o of schemaOf(old).objects.filter((x) => x.type === "table")) execRaw(old, `DROP TABLE ${o.name}`);
      for (const v of ["001_init", "002_events"]) execRaw(old, migration(v));
      execRaw(old, `INSERT INTO mcp_servers (id, name, kind, scope, url, auth_secret_ref, created_at) VALUES
        ('with-secret', 'A', 'external', 'global', 'https://a', 'secret:T', 't'),
        ('without', 'B', 'external', 'global', 'https://b', NULL, 't')`);
      old.close();
      const db = openDb(path);
      expect(rowsOf(db, "mcp_servers").map((r) => [(r as { id: string }).id, (r as { auth: string }).auth]))
        .toEqual([["with-secret", "secret"], ["without", "none"]]);
      db.close();
    });
  });

  // An older build left either 001 alone (before 002 existed) or 001 plus 002, and no schema_migrations.
  for (const [state, legacy] of [["001 only", ["001_init"]], ["001 and 002", ["001_init", "002_events"]]] as const) {
    it(`upgrades a database an older build left at ${state} to the fresh schema, keeping its rows`, () => {
      withFile((path) => {
        const fresh = openDb(":memory:");
        const want = schemaOf(fresh);
        fresh.close();

        // Build the legacy file from empty with the migrations' SQL alone, as the older openDb did.
        const legacyDb = openDb(path);
        for (const o of schemaOf(legacyDb).objects.filter((x) => x.type === "table")) execRaw(legacyDb, `DROP TABLE ${o.name}`);
        expect(schemaOf(legacyDb).objects).toEqual([]);
        for (const v of legacy) execRaw(legacyDb, migration(v));
        execRaw(legacyDb, SEED);
        const before = Object.fromEntries(["bots", "grants", "automations", "audit"].map((t) => [t, rowsOf(legacyDb, t)]));
        const runsBefore = rowsOf(legacyDb, "automation_runs") as Record<string, unknown>[];
        legacyDb.close();

        const db = openDb(path);
        const got = schemaOf(db);
        expect(got).toEqual(want);
        for (const [t, rows] of Object.entries(before)) expect(rowsOf(db, t)).toEqual(rows);
        expect(rowsOf(db, "automation_runs")).toEqual(runsBefore.map((r) => ({ kind: "slot", ...r })));
        expect((rowsOf(db, "schema_migrations") as { version: string }[]).map((r) => r.version)).toEqual(["001_init", "002_events", "003_mcp_oauth"]);
        db.close();
      });
    });
  }
});
