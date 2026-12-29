# 5. Write an append-only audit row before the action

## Status

Accepted. Recorded on 2026-12-29 from a decision already in the code.

## Context

The operator must be able to trust the record of what each bot did. Telemetry can be lost when an exporter fails, so it cannot be that record.

## Decision

Keep an `audit` table in the database. The policy middleware writes the `tool_call` row before the tool runs; if the write fails, the tool does not run. State changes that need an audit row commit with it in one transaction. The database refuses changes to existing rows: triggers in both databases, plus missing privileges for the application role in Postgres.

## Consequences

- A failing audit write stops tool calls. Safety wins over availability.
- Result rows (`tool_result`, `host_action`) come after the action. The `tool_call` row is the one that gates it.
- The table only grows. The code has no retention or cleanup.
- The live feed, the chat history and the tool call count of the console all read from it.

Sources: `src/policy/middleware.ts`, `src/store/port.ts`, `src/store/sqlite/migrations/001_init.sql`, `src/store/postgres/migrations/001_init.sql`, `src/store/postgres/migrate.ts`, `docs/superpowers/specs/2026-12-16-deepbots-poc-design.md`.
