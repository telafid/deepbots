# 2. Give access only through explicit grants, with a global deny that wins

## Status

Accepted. Recorded on 2026-12-29 from a decision already in the code.

## Context

A bot is driven by a model that can be wrong or manipulated. A default capability, or one inherited from a library, would be access nobody chose.

## Decision

A bot starts with an empty grant, and an empty grant allows nothing. The effective capabilities of a run are the grant, narrowed by the automation's `toolsAllow`, minus the global deny. The bot factory builds only the tools those capabilities unlock. The policy middleware then hides any other tool from the model and refuses a call to it.

## Consequences

- A tool must pass two layers, so an error in one does not expose it.
- Every new tool needs a capability in `src/policy/capabilities.ts` before a bot can use it.
- `toolsAllow` can only narrow. A bot that needs more access needs a new grant.
- The simulator calls the same policy functions as the runtime, so the two do not drift.

Sources: `src/policy/capabilities.ts`, `src/policy/middleware.ts`, `src/policy/simulate.ts`, `src/bots/factory.ts`.
