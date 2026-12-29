# 4. Assemble bots with createAgent, not createDeepAgent

## Status

Accepted. Recorded on 2026-12-29 from a decision already in the code.

## Context

`createDeepAgent` from deepagents turns on tools and middleware by default. Turning them off depends on internal middleware names, and a missed default would be a capability nobody granted.

## Decision

Build every bot with the plain `createAgent` from `langchain`. Add only the deepagents middleware that the run's effective capabilities ask for, and put the policy middleware last.

## Consequences

- Nothing exists in a bot without a capability behind it.
- deepbots wires filesystem, todo, subagent and approval middleware itself.
- A feature that deepagents adds by default does not reach a bot until someone wires it.

Sources: `src/bots/factory.ts`, `docs/superpowers/specs/2026-12-16-deepbots-poc-design.md`.
