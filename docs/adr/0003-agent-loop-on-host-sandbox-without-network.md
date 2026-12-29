# 3. Run the agent loop on the host and commands in a sandbox without network

## Status

Accepted. Recorded on 2026-12-29 from a decision already in the code.

## Context

The agent loop needs the model key and other credentials. Commands and files chosen by the model must not reach them. The POC spec also considered running the loop inside the sandbox, which puts the keys in the container, and a managed sandbox, which sends the data to a third party.

## Decision

The loop runs in the host process. Each bot gets one Docker container with no network, a read-only root filesystem, all Linux capabilities dropped, and one bind mount: its own workspace. External access goes through the host: git actions, MCP tools and the browser, each behind a capability.

## Consequences

- Model keys and tokens stay out of the container.
- Each shell command or file operation costs a round trip to the container.
- A container whose settings differ from the expected hardening is removed and created again.
- The bot cannot install packages from the network inside the sandbox.
- The `SandboxProvider` interface leaves room for another provider.

Sources: `src/sandbox/provider.ts`, `src/sandbox/docker.ts`, `src/host/actions.ts`, `docs/superpowers/specs/2026-12-16-deepbots-poc-design.md`.
