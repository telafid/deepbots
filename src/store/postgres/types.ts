import pg from "pg";
import type { CustomTypesConfig } from "pg";

const INT8_OID = 20;

/** `int8` as a JS number; a value past `Number.MAX_SAFE_INTEGER` throws instead of losing digits. */
export function parseInt8(s: string): number {
  const n = Number(s);
  if (!Number.isSafeInteger(n)) throw new RangeError("int8 value out of the safe integer range");
  return n;
}

/**
 * Per-query type parsers: `int8` (bigint, identity columns) comes back as a number. Passed on each
 * query instead of `pg.types.setTypeParser`, so other users of `pg` in the process are untouched.
 */
export const PG_TYPES: CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: "text" | "binary") =>
    oid === INT8_OID && format !== "binary" ? parseInt8 : pg.types.getTypeParser(oid, format)) as CustomTypesConfig["getTypeParser"],
};

/** Postgres refuses NUL in `text`: every string written is passed through this first. */
export const scrubNul = (s: string): string => s.replaceAll("\u0000", "\uFFFD");
