# 14. Log in to MCP servers on the host and seal the tokens in the store

## Status

Accepted. Recorded on 2026-12-29 from a decision already in the code.

## Context

Many external MCP servers ask for an OAuth login. A fixed token in `.env` expires and has to be copied by hand.

## Decision

The operator logs in through the console, and the host runs the OAuth flow with PKCE through the MCP SDK. Tokens, client data and the code verifier are encrypted with AES-256-GCM under `DEEPBOTS_OAUTH_KEY` before they reach the store. The host refreshes tokens during bot runs. Only the operator can start a login.

## Consequences

- One login serves every bot granted a tool of that server. The grant stays the bot's only door.
- A lost key means a new login for each server. Without a key, OAuth login is off.
- The authorization server must support dynamic client registration.
- A definitive refresh failure marks the login `expired`. The tool call fails and the run goes on.

Sources: `src/mcp/oauth/login.ts`, `src/mcp/oauth/provider.ts`, `src/mcp/oauth/seal.ts`, `src/mcp/client.ts`, `docs/superpowers/specs/2026-12-17-mcp-oauth-design.md`.
