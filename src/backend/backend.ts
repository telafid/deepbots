import { resolve } from "node:path";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import type { Config, Role } from "../config/env.ts";
import type { Coordination } from "../coordination/port.ts";
import type { Store } from "../store/port.ts";
import { PostgresBackend, type PostgresBackendOptions } from "./postgres.ts";
import { SqliteBackend } from "./sqlite.ts";

export type { Role };

/** One database and everything built on it. See "A fábrica de backend" in the storage backends spec. */
export interface Backend {
  readonly kind: "sqlite" | "postgres";
  /** The process roles this backend accepts. */
  readonly roles: ReadonlySet<Role>;
  store(): Store;
  checkpointer(): BaseCheckpointSaver;
  coordination(): Coordination;
  /** Migrations current, audit privileges. */
  assertReady(): Promise<void>;
  close(): Promise<void>;
}

/** Picks the backend by `cfg.databaseUrl`: empty or `sqlite:<path>` is SQLite; `postgres://` is Postgres. */
export function openBackend(cfg: Config, opts: PostgresBackendOptions = {}): Promise<Backend> {
  const url = cfg.databaseUrl;
  if (url === "") return Promise.resolve(SqliteBackend.open(cfg.dbPath, cfg));
  if (url.startsWith("sqlite:")) {
    const path = url.slice("sqlite:".length);
    if (!path) return Promise.reject(new Error("DEEPBOTS_DATABASE_URL: informe o caminho em sqlite:<caminho>"));
    return Promise.resolve(SqliteBackend.open(path === ":memory:" ? path : resolve(path), cfg));
  }
  if (/^postgres(ql)?:\/\//.test(url)) return Promise.resolve(PostgresBackend.open(url, cfg, opts));
  // Never echo the url: it may carry a password.
  return Promise.reject(new Error("DEEPBOTS_DATABASE_URL não reconhecida: use sqlite:<caminho> ou postgres://…"));
}
