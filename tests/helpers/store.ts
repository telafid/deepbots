import { MemoryCoordination } from "../../src/coordination/memory.ts";
import { SecretCache } from "../../src/policy/secret-cache.ts";
import type { Store } from "../../src/store/port.ts";
import { openDb } from "../../src/store/sqlite/db.ts";
import { createSqliteStore } from "../../src/store/sqlite/store.ts";
import { failAuditInserts } from "../../src/store/sqlite/testing.ts";

/**
 * An in-memory SQLite store, and one coordination to share between every runner on that store
 * (as one process would). `failAuditInserts(true)` makes every audit insert fail until switched off.
 */
export function memStore(): { store: Store; coordination: MemoryCoordination; failAuditInserts(on: boolean): void } {
  const db = openDb(":memory:");
  return {
    store: createSqliteStore(db), coordination: new MemoryCoordination(), failAuditInserts: (on) => failAuditInserts(db, on),
  };
}

/** An empty masking cache, for tests that build a module without `compose`. */
export function testSecretCache(statics: string[] = []): SecretCache {
  return new SecretCache(async () => [], statics);
}
