import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { StoreConflictError } from "../../src/store/errors.ts";
import { checkPostgresReady, migratePostgres } from "../../src/store/postgres/migrate.ts";
import { createPostgresStore } from "../../src/store/postgres/store.ts";
import { APP_ROLE, postgresSkipReason, startPostgres, type TestPostgres } from "../helpers/postgres.ts";
import { defineStoreContract, type StoreHarness } from "./contract.ts";

// A controllable token source for the duplicate-token case; every other call stays random.
const fixedToken = vi.hoisted(() => ({ value: undefined as Buffer | undefined }));
vi.mock("node:crypto", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:crypto")>();
  return {
    ...real,
    randomBytes: ((n: number) => fixedToken.value ?? real.randomBytes(n)) as typeof real.randomBytes,
  };
});

const reason = await postgresSkipReason();

describe.skipIf(!!reason)(`postgres${reason ? ` (skipped: ${reason})` : ""}`, () => {
  let pgc: TestPostgres;

  beforeAll(async () => {
    pgc = await startPostgres();
    await migratePostgres(pgc.migrateUrl, APP_ROLE);
  }, 180_000);
  afterAll(async () => {
    await pgc?.stop();
  });

  /** A migrated database of its own, the store as the app role, and an owner client for the guards. */
  async function harness(): Promise<StoreHarness & { appPool: pg.Pool; owner: pg.Client }> {
    const db = await pgc.cloneDatabase();
    const writers: { close(): Promise<void> }[] = [];
    const appPool = new pg.Pool({ connectionString: db.url, max: 4 });
    const owner = new pg.Client({ connectionString: db.migrateUrl });
    await owner.connect();
    const message = async (sql: string): Promise<string> => {
      try {
        await owner.query(sql);
        return "no error";
      } catch (e) {
        return (e as Error).message;
      }
    };
    return {
      store: createPostgresStore(appPool),
      appPool,
      owner,
      failAuditInserts: async (on) => {
        await owner.query("DROP TRIGGER IF EXISTS fail_audit_insert ON audit");
        if (!on) return;
        await owner.query(`CREATE OR REPLACE FUNCTION fail_audit_insert() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'audit insert failed'; END $$`);
        await owner.query("CREATE TRIGGER fail_audit_insert BEFORE INSERT ON audit FOR EACH ROW EXECUTE FUNCTION fail_audit_insert()");
      },
      // As the owner: the app role is already refused by its grants, the owner only by the triggers.
      tryMutateAudit: async () => [
        await message("UPDATE audit SET reason = 'x'"),
        await message("DELETE FROM audit WHERE seq = 1"),
        await message("TRUNCATE audit"),
      ],
      insertPendingSkill: async (botId, name) => {
        const id = `forced-${name}`;
        await owner.query("INSERT INTO skills (id, bot_id, name, description, body, status, created_at) VALUES ($1,$2,$3,'d','b','pending',$4)",
          [id, botId, name, new Date().toISOString()]);
        return id;
      },
      openAuditWriter: async () => {
        const c = new pg.Client({ connectionString: db.url });
        await c.connect();
        await c.query("BEGIN");
        writers.push({ close: () => c.end() });
        return {
          append: async (e) => {
            await c.query("INSERT INTO audit (ts, bot_id, run_id, actor, initiator, kind, reason) VALUES ($1,$2,$3,$4,$5,$6,$7)",
              [e.ts, e.botId, e.runId, e.actor, e.initiator, e.kind, e.reason ?? null]);
          },
          commit: async () => {
            await c.query("COMMIT");
          },
        };
      },
      close: async () => {
        await Promise.all(writers.splice(0).map((w) => w.close().catch(() => undefined)));
        await appPool.end();
        await owner.end();
        await db.drop();
      },
    };
  }

  defineStoreContract("postgres store", harness);

  describe("postgres only", () => {
    const open: { close(): Promise<void> }[] = [];
    const h = async () => {
      const x = await harness();
      open.push(x);
      return x;
    };
    afterAll(async () => {
      await Promise.all(open.splice(0).map((x) => x.close()));
    });

    it("feed lag is unknown without pg_read_all_stats and counts another role's writer with it", async () => {
      const { store, owner } = await h();
      expect(await store.audit.feedLag()).toEqual({ lagMs: null, reason: "sem pg_read_all_stats" });
      const admin = new pg.Client({ connectionString: pgc.superUrl });
      await admin.connect();
      try {
        await admin.query(`GRANT pg_read_all_stats TO ${APP_ROLE}`);
        // An open writer of another role (the owner) holds the horizon.
        await owner.query("BEGIN");
        await owner.query("SELECT pg_current_xact_id()");
        await new Promise((r) => setTimeout(r, 300));
        const lag = await store.audit.feedLag();
        await owner.query("COMMIT");
        expect(typeof lag.lagMs).toBe("number");
        expect(lag.lagMs).toBeGreaterThanOrEqual(250);
      } finally {
        await owner.query("ROLLBACK").catch(() => undefined);
        await admin.query(`REVOKE pg_read_all_stats FROM ${APP_ROLE}`);
        await admin.end();
      }
    });

    it("NUL in a tool result is stored as U+FFFD", async () => {
      const { store } = await h();
      await store.audit.append({
        ts: new Date().toISOString(), botId: "b1", runId: "r1", actor: "bot", initiator: "manual",
        kind: "tool_result", tool: "t", reason: "a\u0000b",
      });
      expect((await store.audit.list({}))[0]?.reason).toBe("a\uFFFDb");
    });

    it("unique violation error has no detail", async () => {
      const { store } = await h();
      const token = "ab".repeat(16);
      fixedToken.value = Buffer.from(token, "hex");
      try {
        expect(await store.mcpTokens.issue("b1")).toBe(token);
        const err = await store.mcpTokens.issue("b2").then(() => undefined, (e: unknown) => e);
        expect(err).toBeInstanceOf(StoreConflictError);
        expect(String(err)).not.toContain(token);
        expect(JSON.stringify(err)).not.toContain(token);
        expect((err as { cause?: unknown }).cause).toBeUndefined();
      } finally {
        fixedToken.value = undefined;
      }
    });

    it("app role cannot write tx_id or seq", async () => {
      const { appPool, owner } = await h();
      const cols = "ts, bot_id, run_id, actor, initiator, kind";
      const vals = "'t', NULL, NULL, 'operator', 'manual', 'grant'";
      await expect(appPool.query(`INSERT INTO audit (tx_id, ${cols}) VALUES ('1', ${vals})`)).rejects.toThrow(/permission denied/);
      await expect(appPool.query(`INSERT INTO audit (seq, ${cols}) OVERRIDING SYSTEM VALUE VALUES (999, ${vals})`))
        .rejects.toThrow(/permission denied/);
      // The trigger holds even for the owner: tx_id is the writing transaction, and a chosen seq fails.
      const [row] = (await owner.query(
        `INSERT INTO audit (tx_id, ${cols}) VALUES ('1', ${vals}) RETURNING tx_id::text = pg_current_xact_id()::text AS stamped`)).rows;
      expect(row.stamped).toBe(true);
      await expect(owner.query(`INSERT INTO audit (seq, ${cols}) OVERRIDING SYSTEM VALUE VALUES (999, ${vals})`)).rejects.toThrow();
      expect((await owner.query("SELECT count(*)::int AS n FROM audit WHERE seq = 999")).rows[0].n).toBe(0);
    });

    it("ready check refuses an owner role", async () => {
      const { appPool } = await h();
      const db = await pgc.cloneDatabase();
      const ownerPool = new pg.Pool({ connectionString: db.migrateUrl, max: 1 });
      try {
        await expect(checkPostgresReady(appPool)).resolves.toBeUndefined();
        await expect(checkPostgresReady(ownerPool)).rejects.toThrow(/dono da tabela audit/);
      } finally {
        await ownerPool.end();
        await db.drop();
      }
    });

    it("ready check and migrate refuse a schema newer than this build", async () => {
      const db = await pgc.cloneDatabase();
      const appPool = new pg.Pool({ connectionString: db.url, max: 1 });
      const owner = new pg.Client({ connectionString: db.migrateUrl });
      await owner.connect();
      try {
        await owner.query("INSERT INTO schema_migrations (version, applied_at) VALUES ('999_from_the_future', 'x')");
        const newer = "O banco tem uma versão de esquema mais nova que esta versão do deepbots";
        await expect(checkPostgresReady(appPool)).rejects.toThrow(newer);
        await expect(migratePostgres(db.migrateUrl, APP_ROLE)).rejects.toThrow(newer);
      } finally {
        await owner.end();
        await appPool.end();
        await db.drop();
      }
    });

    it("ready check refuses a database without the checkpoint tables", async () => {
      const db = await pgc.cloneDatabase();
      const appPool = new pg.Pool({ connectionString: db.url, max: 1 });
      const owner = new pg.Client({ connectionString: db.migrateUrl });
      await owner.connect();
      try {
        await expect(checkPostgresReady(appPool)).resolves.toBeUndefined();
        await owner.query("DROP TABLE checkpoints");
        await expect(checkPostgresReady(appPool)).rejects.toThrow(/checkpoints.*deepbots db migrate/);
      } finally {
        await owner.end();
        await appPool.end();
        await db.drop();
      }
    });
  });
});
