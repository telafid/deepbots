import { readdirSync, readFileSync } from "node:fs";
import Database from "better-sqlite3";

export type Db = Database.Database;

const DIR = new URL("./migrations/", import.meta.url);

/** The numbered migrations shipped with this build, in order. */
export const MIGRATIONS: { version: string; sql: string }[] = readdirSync(DIR)
  .filter((f) => /^\d{3}_.+\.sql$/.test(f))
  .sort()
  .map((f) => ({ version: f.replace(/\.sql$/, ""), sql: readFileSync(new URL(f, DIR), "utf8") }));

/**
 * A database opened before `schema_migrations` existed already holds a migration the table does
 * not list. 001 is idempotent (`IF NOT EXISTS`), so it runs again. 002 adds a column, which SQLite
 * cannot add twice: it counts as applied when the column is there.
 */
function appliedBeforeTracking(db: Db, version: string): boolean {
  if (version !== "002_events") return false;
  const cols = db.prepare("PRAGMA table_info(automation_runs)").all() as { name: string }[];
  return cols.some((c) => c.name === "kind");
}

/** Applies each missing migration in its own transaction and records it in `schema_migrations`. */
function migrate(db: Db): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  const applied = new Set((db.prepare("SELECT version FROM schema_migrations").all() as { version: string }[]).map((r) => r.version));
  const record = db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)");
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    db.transaction(() => {
      if (!appliedBeforeTracking(db, m.version)) db.exec(m.sql);
      record.run(m.version, new Date().toISOString());
    }).immediate();
  }
}

/** Opens (or creates) the SQLite database and applies the missing migrations. */
export function openDb(path: string): Db {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  migrate(db);
  return db;
}
