import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { createCheckpointer } from "../bots/factory.ts";
import type { Config, Role } from "../config/env.ts";
import { MemoryCoordination } from "../coordination/memory.ts";
import type { Coordination } from "../coordination/port.ts";
import { openDb, type Db } from "../store/sqlite/db.ts";
import type { Store } from "../store/port.ts";
import { createSqliteStore } from "../store/sqlite/store.ts";
import type { Backend } from "./backend.ts";

const SQLITE_ROLES: ReadonlySet<Role> = new Set<Role>(["all"]);

/** The SQLite store, the SQLite checkpointer and in-process coordination: one process only. */
export class SqliteBackend implements Backend {
  readonly kind = "sqlite" as const;
  readonly roles = SQLITE_ROLES;
  private readonly sqliteStore: Store;
  private readonly saver: BaseCheckpointSaver;
  private readonly coord: Coordination;
  private closed?: Promise<void>;

  /** Builds on an open `db` (tests pass their own handle). `migrate` already ran in `openDb`. */
  constructor(private readonly db: Db, cfg: Pick<Config, "dataDir" | "replicaId">) {
    mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
    this.sqliteStore = createSqliteStore(db);
    this.saver = createCheckpointer(cfg);
    this.coord = new MemoryCoordination({ replicaId: cfg.replicaId });
  }

  /** Opens (or creates) the database at `path` and applies the schema. */
  static open(path: string, cfg: Pick<Config, "dataDir" | "replicaId">): SqliteBackend {
    mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    return new SqliteBackend(openDb(path), cfg);
  }

  store(): Store { return this.sqliteStore; }
  checkpointer(): BaseCheckpointSaver { return this.saver; }
  coordination(): Coordination { return this.coord; }

  /** The schema is applied on open; there is no separate migration step with SQLite. */
  assertReady(): Promise<void> { return Promise.resolve(); }

  close(): Promise<void> {
    this.closed ??= this.coord.close().then(() => this.sqliteStore.close());
    return this.closed;
  }
}
