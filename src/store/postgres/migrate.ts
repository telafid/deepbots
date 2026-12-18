import { readdirSync, readFileSync } from "node:fs";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import pg from "pg";
import type { Pool } from "pg";
import { StoreError } from "../errors.ts";
import { wrapPgError } from "./errors.ts";
import { q } from "./sql.ts";

const DIR = new URL("./migrations/", import.meta.url);

/** The numbered migrations shipped with this build, in order. */
export const MIGRATIONS: { version: string; sql: string }[] = readdirSync(DIR)
  .filter((f) => /^\d{3}_.+\.sql$/.test(f))
  .sort()
  .map((f) => ({ version: f.replace(/\.sql$/, ""), sql: readFileSync(new URL(f, DIR), "utf8") }));

/** Fixed key of the migration advisory lock: two `migrate` runs never apply at the same time. */
const MIGRATE_LOCK = 7_243_118_001;
const ROLE = /^[a-z_][a-z0-9_]{0,62}$/;
const CHECKPOINT_TABLES = ["checkpoints", "checkpoint_blobs", "checkpoint_writes"];
const KNOWN = new Set(MIGRATIONS.map((m) => m.version));

/** Applied versions this build does not ship: a newer deepbots migrated the database. Refuse. */
function refuseNewerSchema(applied: Iterable<string>): void {
  const unknown = [...applied].filter((v) => !KNOWN.has(v)).sort();
  if (unknown.length) {
    throw new StoreError(
      `O banco tem uma versão de esquema mais nova que esta versão do deepbots (${unknown.join(", ")}): atualize o deepbots antes de usar este banco.`,
    );
  }
}

/**
 * Applies the missing migrations as the owner role, then creates the checkpointer tables and
 * grants them to `appRole`. A session advisory lock, held on one connection, serializes runs.
 */
export async function migratePostgres(migrateUrl: string, appRole: string): Promise<void> {
  if (!ROLE.test(appRole)) throw new StoreError(`nome de papel inválido: ${JSON.stringify(appRole)}`);
  const role = `"${appRole}"`;
  const client = new pg.Client({ connectionString: migrateUrl });
  // A dropped connection also fails the awaited query, which reports it; the listener only keeps
  // the 'error' event from crashing the process.
  client.on("error", () => undefined);
  try {
    await client.connect();
  } catch (e) {
    throw wrapPgError(e);
  }
  let locked = false;
  try {
    await q(client, "SELECT pg_advisory_lock($1)", [MIGRATE_LOCK]);
    locked = true;
    await q(client, "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at text NOT NULL)");
    const applied = new Set((await q<{ version: string }>(client, "SELECT version FROM schema_migrations")).map((r) => r.version));
    refuseNewerSchema(applied);
    for (const m of MIGRATIONS) {
      if (applied.has(m.version)) continue;
      await q(client, "BEGIN");
      try {
        await q(client, m.sql.replaceAll("{{app_role}}", role));
        await q(client, "INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)", [m.version, new Date().toISOString()]);
        await q(client, "COMMIT");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      }
    }
    const saver = PostgresSaver.fromConnString(migrateUrl);
    try {
      await saver.setup();
    } catch (e) {
      throw wrapPgError(e);
    } finally {
      await saver.end().catch(() => undefined);
    }
    await q(client, `GRANT SELECT, INSERT, UPDATE, DELETE ON ${CHECKPOINT_TABLES.join(", ")} TO ${role}`);
    await q(client, `GRANT SELECT ON checkpoint_migrations TO ${role}`);
  } finally {
    if (locked) await client.query("SELECT pg_advisory_unlock($1)", [MIGRATE_LOCK]).catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

/**
 * Refuses to serve when the schema is behind or ahead of this build, when the checkpointer tables
 * are missing, or when the connected role could rewrite
 * the audit log: it owns `audit` (or is a member of its owner), or holds UPDATE, DELETE or TRUNCATE
 * on it. A superuser holds them all, so it is refused too.
 */
export async function checkPostgresReady(pool: Pool): Promise<void> {
  const table = await q<{ ok: boolean }>(pool, "SELECT to_regclass('schema_migrations') IS NOT NULL AS ok");
  if (!table[0]?.ok) throw new StoreError("o banco não tem migrações aplicadas: rode `deepbots db migrate`");
  const applied = new Set((await q<{ version: string }>(pool, "SELECT version FROM schema_migrations")).map((r) => r.version));
  refuseNewerSchema(applied);
  const missing = MIGRATIONS.map((m) => m.version).filter((v) => !applied.has(v));
  if (missing.length) {
    throw new StoreError(`faltam migrações no banco (${missing.join(", ")}): rode \`deepbots db migrate\``);
  }
  // The checkpointer tables come from `migrate` too (PostgresSaver.setup), outside schema_migrations.
  const checkpoints = await q<{ ok: boolean }>(pool, "SELECT to_regclass('checkpoints') IS NOT NULL AS ok");
  if (!checkpoints[0]?.ok) {
    throw new StoreError("o banco não tem as tabelas de checkpoints: rode `deepbots db migrate`");
  }
  const rows = await q<{ role: string; owns: boolean; upd: boolean; del: boolean; trunc: boolean }>(pool, `
    SELECT current_user AS role,
           pg_has_role(current_user, c.relowner, 'MEMBER') AS owns,
           has_table_privilege(current_user, c.oid, 'UPDATE') AS upd,
           has_table_privilege(current_user, c.oid, 'DELETE') AS del,
           has_table_privilege(current_user, c.oid, 'TRUNCATE') AS trunc
      FROM pg_class c WHERE c.oid = 'audit'::regclass`);
  const r = rows[0];
  if (!r) throw new StoreError("o banco não tem a tabela audit: rode `deepbots db migrate`");
  if (r.owns) {
    throw new StoreError(`o papel ${r.role} é dono da tabela audit: a aplicação deve conectar com o papel da aplicação, não com o dono`);
  }
  const rights = [r.upd && "UPDATE", r.del && "DELETE", r.trunc && "TRUNCATE"].filter(Boolean);
  if (rights.length) {
    throw new StoreError(`o papel ${r.role} tem ${rights.join(", ")} na tabela audit: tire esses direitos, a auditoria é só de inserção`);
  }
}
