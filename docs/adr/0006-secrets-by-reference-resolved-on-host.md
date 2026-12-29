# 6. Keep secrets as references and resolve them on the host

## Status

Accepted. Recorded on 2026-12-29 from a decision already in the code.

## Context

Bots, the architect and stored configuration need to point at credentials without holding them. A secret value in a prompt, a container, an audit row or a span is a leak.

## Decision

Configuration holds only `secret:<NAME>`. Before it uses a secret for a git action, an MCP server or a hook, the host checks that the operator scoped the secret to that place. The model key needs no scope, because only the host's own model client uses it. Each value resolved for use enters a process-wide cache first. Audit rows, spans and other text that leaves the process must be masked with that cache.

## Consequences

- A new git, MCP or hook secret works only after the operator adds a scope for it.
- If the cache cannot load at startup, the process does not start. A later failed refresh keeps the previous list.
- Masking matches whole values of at least four characters. A shorter secret, or one split in two, is not masked.
- Code must mask before it cuts a text, because a cut value no longer matches.

Sources: `src/config/env.ts`, `src/policy/secret-cache.ts`, `src/policy/mask.ts`, `src/mcp/hosted.ts`, `src/bots/model.ts`, `src/main.ts`, `AGENTS.md`.
