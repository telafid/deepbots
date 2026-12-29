# 7. Suspend a run while it waits for human approval

## Status

Accepted. Recorded on 2026-12-29 from a decision already in the code.

## Context

Some tool calls need a human decision, which can take hours. The process may restart in the meantime.

## Decision

Use the LangGraph human-in-the-loop interrupt. The run stops, its state goes to the checkpointer, and its status becomes `waiting_approval`. The operator's decision resumes it. An approval with no decision expires after 24 hours. With approval on, which is the default, the architect tools that widen access wait the same way. Only operator routes decide.

## Consequences

- A waiting run survives a restart, because the checkpoint and the approval are both stored.
- A thread with a pending approval refuses new runs until the decision.
- Expiry ends the run as `expired`, and an automation counts it as a failure.
- A gated tool is removed from subagents, because the interrupt is not wired there.

Sources: `src/bots/runner.ts`, `src/bots/factory.ts`, `src/architect/agent.ts`, `src/architect/tools.ts`, `src/api/server.ts`.
