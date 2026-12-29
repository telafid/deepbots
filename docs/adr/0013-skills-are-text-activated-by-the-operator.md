# 13. Treat skills as text that only the operator activates

## Status

Accepted. Recorded on 2026-12-29 from a decision already in the code.

## Context

A bot can learn a procedure worth keeping. Text that a bot writes for its own later runs is also a path for persistent prompt injection. The skills middleware of deepagents reads files from a backend the bot may be able to write.

## Decision

Store skills in the database. A bot proposes one as `pending`, and only the operator API activates it. A skill is text: loading it changes no grant, deny or gate. `load_skill` returns the body as reference data inside a block with a random id.

## Consequences

- Neither a bot nor the architect can activate a skill. A test in `tests/skills.test.ts` checks that only the API route decides.
- The operator has to read the body before approving, because it returns to the bot's context.
- The tools a skill mentions still need their own grant.
- Subagents get no skill tools.

Sources: `src/skills/tools.ts`, `src/api/server.ts`, `src/bots/factory.ts`, `docs/superpowers/specs/2026-12-16-bot-skills-design.md`.
