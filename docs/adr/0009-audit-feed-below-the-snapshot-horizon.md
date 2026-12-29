# 9. Read the Postgres audit feed below the snapshot horizon

## Status

Accepted. Recorded on 2026-12-29 from a decision already in the code.

## Context

The console follows the audit live through a cursor. In Postgres, transactions can commit out of `seq` order, so a cursor on `seq` would skip a row that commits late. Writing all audit rows in series would avoid that, but it would make every writer wait.

## Decision

Stamp each audit row with its transaction id. The feed returns only rows whose transaction id is below `pg_snapshot_xmin`, ordered by `(tx_id, seq)`. The cursor is opaque to clients: `<tx_id>.<seq>` in Postgres and `seq` in SQLite.

## Consequences

- The feed never skips a row, and audit writes stay concurrent.
- Feed order is transaction id order, not commit order.
- A long write transaction anywhere in the Postgres cluster delays the feed. deepbots therefore needs its own cluster, role timeouts and the `/api/events/lag` route.
- A cursor from one backend is invalid in the other. The API answers 400 and the console starts again from the head.

Sources: `src/store/port.ts`, `src/store/postgres/store.ts`, `src/store/postgres/migrations/001_init.sql`, `web/src/api/sse.ts`, `docs/superpowers/specs/2026-12-17-storage-backends-design.md`.
