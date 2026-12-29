# 8. Use an async store port with named atomic operations and handwritten adapters

## Status

Accepted. Recorded on 2026-12-29 from a decision already in the code.

## Context

deepbots must run on SQLite with no setup and also on Postgres. An async port removes the atomicity that synchronous SQLite calls gave for free. A generic `transaction(async fn)` does not work with `better-sqlite3` and lets a caller forget the audit row.

## Decision

Define one async `Store` port with a repository per aggregate. Writes that must land together are named operations in `AtomicOps`, and the port exposes no generic transaction. Write the SQLite and Postgres adapters by hand, each with its own migrations. `openBackend` picks the database from `DEEPBOTS_DATABASE_URL`.

## Consequences

- "Audit row and action together" is part of the port's contract, not a caller's habit.
- The SQL exists twice. The contract suite in `tests/store/contract.ts` keeps both copies equal, so each new operation needs a case there.
- A SQLite transaction holds no `await`.
- SQLite migrates on open. Postgres migrates with `deepbots db migrate` under the owner role, and startup refuses an outdated schema.

Sources: `src/store/port.ts`, `src/store/sqlite/atomic.ts`, `src/store/postgres/sql.ts`, `src/backend/backend.ts`, `docs/superpowers/specs/2026-12-17-storage-backends-design.md`.
