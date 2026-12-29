# 1. Record architecture decisions

## Status

Accepted. Recorded on 2026-12-29.

## Context

The design decisions of deepbots live in long specs under `docs/superpowers/specs/`. A spec covers a whole area, so one decision and its reason are hard to find.

## Decision

Record each architecture decision in its own file, `docs/adr/NNNN-title.md`, with the sections Status, Context, Decision and Consequences. Number the files in order. When a decision changes, write a new ADR and mark the old one as superseded.

## Consequences

- A reader finds one decision without reading a whole spec.
- The specs stay the place for detailed design. An ADR points to them.
- ADRs 0002 and later describe decisions the code already showed when this record began.

Sources: `AGENTS.md`, `docs/superpowers/specs/`, `factory.yml`.
