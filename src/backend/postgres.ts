import { mkdirSync } from "node:fs";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import pg from "pg";
import { databaseSecrets, type Config, type Role } from "../config/env.ts";
import { MemoryCoordination } from "../coordination/memory.ts";
import type { Coordination } from "../coordination/port.ts";
import { maskSecrets } from "../policy/mask.ts";
import { wrapPgError } from "../store/postgres/errors.ts";
import { checkPostgresReady } from "../store/postgres/migrate.ts";
import { one } from "../store/postgres/sql.ts";
import type { Store } from "../store/port.ts";
import { createPostgresStore } from "../store/postgres/store.ts";
import type { Backend } from "./backend.ts";

const POSTGRES_ROLES: ReadonlySet<Role> = new Set<Role>(["all"]);

/**
 * Fixed key of the single-process advisory lock (session level, per database). Held by every
 * `all` process for its whole life on a dedicated connection; distinct from the migration lock
 * (7_243_118_001 in `store/postgres/migrate.ts`).
 */
export const PROCESS_LOCK = 7_243_118_002;

export type PostgresBackendOptions = {
  /**
   * Called once when the process lock is lost after `assertReady` took it. The process must stop
   * (`main` shuts down with exit code 1): it no longer excludes a second replica.
   */
  onLockLost?: () => void;
  /** Lock probe overrides, for tests. Defaults: `SELECT 1` every `LOCK_PROBE_MS`, `LOCK_PROBE_TIMEOUT_MS` to answer. */
  lockProbe?: { intervalMs?: number; timeoutMs?: number; query?: (client: pg.Client) => Promise<unknown> };
};

/**
 * How often the lock session is probed with `SELECT 1`. A silent drop (NAT, failover without a
 * reset) emits no 'end' or 'error' until a write fails, and Postgres has already freed the lock.
 */
export const LOCK_PROBE_MS = 5_000;
/** A probe with no answer in this time counts as a lost lock (a dropped link hangs, it does not fail). */
export const LOCK_PROBE_TIMEOUT_MS = 5_000;
/** TCP keepalive on the lock connection starts after this idle time (the OS default is hours). */
const LOCK_KEEPALIVE_DELAY_MS = 10_000;

export const LOCK_MESSAGE = "Outra réplica do deepbots já usa este banco. Até a separação entre API e worker, rode uma réplica só.";

/**
 * The Postgres store, the `PostgresSaver` on the same database and in-process coordination. Phase 1
 * runs one replica only: `assertReady` takes the process lock, so in-process coordination is
 * enough. `PostgresCoordination` comes with phase 2.
 */
export class PostgresBackend implements Backend {
  readonly kind = "postgres" as const;
  readonly roles = POSTGRES_ROLES;
  private readonly pool: pg.Pool;
  private readonly saverPool: pg.Pool;
  private readonly pgStore: Store;
  private readonly saver: PostgresSaver;
  private readonly coord: Coordination;
  private lock?: pg.Client;
  private closed?: Promise<void>;
  private lockLost = false;
  private probeTimer?: NodeJS.Timeout;

  private constructor(
    private readonly url: string,
    cfg: Pick<Config, "dataDir" | "replicaId">,
    private readonly opts: PostgresBackendOptions,
  ) {
    mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
    this.pool = this.watch(new pg.Pool({ connectionString: url }));
    this.saverPool = this.watch(new pg.Pool({ connectionString: url }));
    this.pgStore = createPostgresStore(this.pool);
    // The tables come from `deepbots db migrate`; setup() never runs at startup.
    this.saver = new PostgresSaver(this.saverPool);
    this.coord = new MemoryCoordination({ replicaId: cfg.replicaId });
  }

  /** Builds the pools; nothing connects until the first query or `assertReady`. */
  static open(url: string, cfg: Pick<Config, "dataDir" | "replicaId">, opts: PostgresBackendOptions = {}): PostgresBackend {
    return new PostgresBackend(url, cfg, opts);
  }

  /**
   * The lock session ended (dropped, terminated, server restart): Postgres released the lock, so a
   * second replica may start now. Fail closed: one masked line, then `onLockLost` once. Never
   * reacquired, and ignored once `close` started.
   */
  private watchLock(client: pg.Client): void {
    const lost = (err?: unknown) => {
      if (this.closed || this.lockLost || this.lock !== client) return;
      this.lockLost = true;
      this.stopProbe();
      const why = err === undefined ? "a conexão terminou" : (maskSecrets(wrapPgError(err).message, databaseSecrets(this.url)) as string);
      console.error(`deepbots: a trava de processo no banco se perdeu (${why}). Este processo vai parar.`);
      this.opts.onLockLost?.();
    };
    client.on("error", (err) => lost(err));
    client.on("end", () => lost());
    // Probe the session: any failure, or no answer in time, goes to `lost`. One probe at a time.
    const probe = this.opts.lockProbe?.query ?? ((c: pg.Client) => c.query("SELECT 1"));
    const timeoutMs = this.opts.lockProbe?.timeoutMs ?? LOCK_PROBE_TIMEOUT_MS;
    let inFlight = false;
    this.probeTimer = setInterval(() => {
      if (inFlight || this.closed || this.lockLost || this.lock !== client) return;
      inFlight = true;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`a sonda da trava não respondeu em ${timeoutMs} ms`)), timeoutMs);
        timer.unref();
      });
      Promise.race([probe(client), timeout]).then(
        () => { inFlight = false; },
        (err: unknown) => { inFlight = false; lost(err); },
      ).finally(() => clearTimeout(timer)).catch(() => undefined);
    }, this.opts.lockProbe?.intervalMs ?? LOCK_PROBE_MS);
    this.probeTimer.unref();
  }

  private stopProbe(): void {
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.probeTimer = undefined;
  }

  /**
   * An idle client that loses its connection emits `error` on its pool (or client); without a
   * listener that event would crash the process. One masked line, with the SQLSTATE only.
   */
  private watch<T extends pg.Pool | pg.Client>(emitter: T): T {
    (emitter as unknown as NodeJS.EventEmitter).on("error", (err: unknown) => {
      const text = maskSecrets(wrapPgError(err).message, databaseSecrets(this.url)) as string;
      console.error(`deepbots: conexão com o banco caiu: ${text}`);
    });
    return emitter;
  }

  store(): Store { return this.pgStore; }
  checkpointer(): BaseCheckpointSaver { return this.saver; }
  coordination(): Coordination { return this.coord; }

  /**
   * Migrations current and audit privileges (`checkPostgresReady`), then the process lock on a
   * dedicated connection that stays open until `close`. Another process holding it: refuse.
   */
  async assertReady(): Promise<void> {
    if (this.closed) throw new Error("o backend já foi fechado");
    await checkPostgresReady(this.pool);
    if (this.lock) return;
    // Until it holds the lock, a failure is reported by the awaited calls below.
    const client = new pg.Client({ connectionString: this.url, keepAlive: true, keepAliveInitialDelayMillis: LOCK_KEEPALIVE_DELAY_MS });
    client.on("error", () => undefined);
    try {
      await client.connect();
    } catch (e) {
      await client.end().catch(() => undefined);
      throw wrapPgError(e);
    }
    let ok = false;
    try {
      ok = (await one<{ ok: boolean }>(client, "SELECT pg_try_advisory_lock($1) AS ok", [PROCESS_LOCK]))?.ok === true;
    } finally {
      if (!ok) await client.end().catch(() => undefined);
    }
    if (!ok) throw new Error(LOCK_MESSAGE);
    this.lock = client;
    this.watchLock(client);
  }

  /** Releases the lock (by ending its session) and ends both pools, once. */
  close(): Promise<void> {
    this.closed ??= (async () => {
      this.stopProbe(); // before any await: no probe starts during close, and `lost` ignores one in flight
      await this.coord.close();
      const lock = this.lock;
      this.lock = undefined;
      if (lock) {
        await lock.query("SELECT pg_advisory_unlock($1)", [PROCESS_LOCK]).catch(() => undefined);
        await lock.end().catch(() => undefined);
      }
      await this.saverPool.end().catch(() => undefined);
      await this.pgStore.close();
    })();
    return this.closed;
  }
}
