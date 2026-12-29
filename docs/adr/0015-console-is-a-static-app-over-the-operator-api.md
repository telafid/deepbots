# 15. Serve the console as a static app over the operator API

## Status

Accepted. Recorded on 2026-12-29 from a decision already in the code.

## Context

The operator needs to watch runs live and decide approvals. The API and the audit already hold that data.

## Decision

Build the console in `web/` with Vite and React, as a package with its own lockfile. The API serves `web/dist` at `/`. The console uses the same `/api/*` routes and operator token as the CLI. Live updates are server-sent events read from the audit feed, with `fetch` instead of `EventSource`, which cannot send the `Authorization` header.

## Consequences

- The console has no backend of its own. What it can show or do, the operator API already allows.
- The static files need no token. Every `/api/*` route does.
- The client handles reconnection and its cursor itself.
- The console shows a reply when the run ends. It does not stream tokens.

Sources: `src/api/server.ts`, `web/src/api/sse.ts`, `web/package.json`, `docs/superpowers/specs/2026-12-16-console-ui-design.md`.
