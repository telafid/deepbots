import { StoreConflictError, StoreError } from "../errors.ts";

/**
 * Maps a driver error to a store error. The text is built from the SQLSTATE only: a Postgres
 * error carries `detail`, `where`, `hint` and sometimes the offending value in its message (a
 * unique token, an invalid input), and none of that may leave the process. The original error is
 * not kept as `cause` for the same reason. Store errors pass through unchanged.
 */
export function wrapPgError(err: unknown): StoreError {
  if (err instanceof StoreError) return err;
  const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "";
  if (code === "23505") return new StoreConflictError("o registro já existe");
  // Our own triggers raise P0001 with a fixed text (for example "audit is append-only").
  if (code === "P0001" && err instanceof Error) return new StoreError(err.message);
  if (code === "42501") return new StoreError(`o papel do banco não tem permissão para esta operação (SQLSTATE ${code})`);
  if (code.startsWith("23")) return new StoreError(`o banco recusou a escrita (SQLSTATE ${code})`);
  if (code.startsWith("22")) return new StoreError(`valor inválido para o banco (SQLSTATE ${code})`);
  if (/^[0-9A-Z]{5}$/.test(code)) return new StoreError(`erro do banco (SQLSTATE ${code})`);
  if (code) return new StoreError(`falha ao acessar o banco (${code})`);
  return new StoreError("falha ao acessar o banco");
}
