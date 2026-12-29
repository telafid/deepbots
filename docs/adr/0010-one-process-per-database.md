# 10. Run one process per database for now

## Status

Accepted. Recorded on 2026-12-29 from a decision already in the code.

## Context

Thread locks, rate windows and the scheduler's concurrency limit live in process memory. A second process on the same database would not see them.

## Decision

Accept only the role `all` in both backends. With Postgres, take a session advisory lock at startup and refuse to start when another process holds it. If the lock is lost, exit with code 1 at once. Keep locks and rate windows behind the `Coordination` port, so a later phase can replace them.

## Consequences

- deepbots does not scale out yet. The roles `api` and `worker` exist in the configuration but no backend accepts them.
- Losing the lock ends the process without draining runs. The next startup closes them.
- SQLite has no such lock, so two processes on one file are not coordinated.

Sources: `src/backend/postgres.ts`, `src/backend/sqlite.ts`, `src/coordination/memory.ts`, `src/main.ts`, `README.md`.
