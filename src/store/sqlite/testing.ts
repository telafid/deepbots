import type { Db } from "./db.ts";

// Raw-handle helpers for tests that must break a store invariant on purpose. Production code
// never imports this module; tests use it so that no test needs the driver itself.

/** Makes every audit insert on `db` fail (a temp trigger) until switched off. */
export function failAuditInserts(db: Db, on: boolean): void {
  db.exec("DROP TRIGGER IF EXISTS temp.fail_audit_insert");
  if (on) {
    db.exec("CREATE TEMP TRIGGER fail_audit_insert BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'audit insert failed'); END");
  }
}

/** Tries an UPDATE, a DELETE of one row and a DELETE of every row on `audit`; returns each error message. */
export function tryMutateAudit(db: Db): string[] {
  const messages = (fn: () => void): string => {
    try {
      fn();
      return "no error";
    } catch (e) {
      return (e as Error).message;
    }
  };
  return [
    messages(() => db.prepare("UPDATE audit SET reason = ?").run("x")),
    messages(() => db.prepare("DELETE FROM audit WHERE seq = 1").run()),
    messages(() => db.prepare("DELETE FROM audit").run()),
  ];
}

/** Inserts a `pending` skill without the store's checks or audit row; returns its id. */
export function insertPendingSkill(db: Db, botId: string, name: string): string {
  const id = `forced-${name}`;
  db.prepare("INSERT INTO skills (id, bot_id, name, description, body, status, created_at) VALUES (?,?,?,'d','b','pending',?)")
    .run(id, botId, name, new Date().toISOString());
  return id;
}

/** Every table, index and trigger definition, plus each table's columns, in a stable order. */
export function schemaOf(db: Db): { objects: { type: string; name: string; sql: string | null }[]; columns: Record<string, unknown[]> } {
  const objects = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .all() as { type: string; name: string; sql: string | null }[];
  const columns: Record<string, unknown[]> = {};
  for (const o of objects.filter((x) => x.type === "table")) {
    columns[o.name] = db.prepare(`PRAGMA table_info(${JSON.stringify(o.name)})`).all();
  }
  return { objects, columns };
}

/** Runs raw SQL on `db` (to build a database the way an older build left it). */
export function execRaw(db: Db, sql: string): void {
  db.exec(sql);
}

/** Every row of `table`, ordered by its first column. */
export function rowsOf(db: Db, table: string): unknown[] {
  return db.prepare(`SELECT * FROM ${JSON.stringify(table)} ORDER BY 1`).all();
}
