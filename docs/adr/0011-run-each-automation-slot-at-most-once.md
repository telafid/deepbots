# 11. Run each automation slot at most once

## Status

Accepted. Recorded on 2026-12-29 from a decision already in the code.

## Context

A scheduled run can have external effects. After a crash, the scheduler cannot know how far a run went, and repeating it could repeat the effect.

## Decision

The database holds `next_run_at`, and the scheduler polls it. Before a run starts, a compare-and-set moves `next_run_at` and claims the slot under a unique key. After an outage, only the latest missed slot runs, and only inside a grace window of 10 minutes. An inbound event is claimed under its own key, in the same transaction as its replay key.

## Consequences

- A restart never repeats a slot, but a crash during a run loses it.
- Skipped slots leave an audit row.
- An automation runs one slot at a time. A slot that comes due during a run is skipped.
- Five failures in a row disable the automation.

Sources: `src/scheduler/scheduler.ts`, `src/store/port.ts`, `src/store/sqlite/atomic.ts`.
