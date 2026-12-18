import type { ClientBase, Pool, PoolClient, QueryResultRow } from "pg";
import { wrapPgError } from "./errors.ts";
import { PG_TYPES, scrubNul } from "./types.ts";

/** A pool (one statement, any client) or the client of an open transaction. */
export type Queryable = Pool | ClientBase;
export type Row = Record<string, any>;

/** Runs one statement: strings lose their NUL, int8 comes back as a number, errors are wrapped. */
export async function q<R extends QueryResultRow = Row>(db: Queryable, text: string, values: unknown[] = []): Promise<R[]> {
  const params = values.map((v) => (typeof v === "string" ? scrubNul(v) : v));
  try {
    return (await db.query<R>({ text, values: params, types: PG_TYPES })).rows;
  } catch (e) {
    throw wrapPgError(e);
  }
}

/** The first row of `q`, or undefined. */
export async function one<R extends QueryResultRow = Row>(db: Queryable, text: string, values: unknown[] = []): Promise<R | undefined> {
  return (await q<R>(db, text, values))[0];
}

/**
 * Thrown inside a transaction when a conditional write changed no row: another writer got there
 * first. The transaction rolls back and `tx` resolves with `outcome`.
 */
export class LostRace<T> extends Error {
  constructor(readonly outcome: T) {
    super("lost race");
  }
}

/**
 * Runs `fn` in one transaction on its own pool client: BEGIN, then COMMIT, or ROLLBACK on any
 * throw. A `LostRace` resolves with its outcome. The client is always released; one whose ROLLBACK
 * failed is destroyed instead of going back to the pool.
 */
export async function tx<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (e) {
    throw wrapPgError(e);
  }
  let broken: Error | undefined;
  try {
    await q(client, "BEGIN");
    const out = await fn(client);
    await q(client, "COMMIT");
    return out;
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackErr) {
      broken = rollbackErr instanceof Error ? rollbackErr : new Error("rollback failed");
    }
    if (e instanceof LostRace) return e.outcome as T;
    throw e;
  } finally {
    client.release(broken);
  }
}
