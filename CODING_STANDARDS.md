# Coding standards

The conventions the code already follows. Each one names the file it was read from; where many files follow it, the file is one example. The security rules are in [AGENTS.md](AGENTS.md), and the domain words are in [GLOSSARY.md](GLOSSARY.md).

## Language

- Write code, names and comments in English. Write text for the operator (CLI, UI, README) in Brazilian Portuguese. (source: `AGENTS.md`)
- Write tool names and tool descriptions, which the model reads, in English. (source: `src/architect/tools.ts`)

## Modules and layout

- Use ES modules with the `.ts` or `.tsx` extension in relative imports, and the `node:` prefix for Node built-ins. (source: `src/bots/runner.ts`, `tsconfig.json`)
- Import types with `import type`, or with an inline `type` when the import also brings values. (source: `src/bots/runner.ts`)
- Use named exports in `src/`, not default exports. (source: `src/policy/capabilities.ts`)
- Give each area its own directory under `src/`, and split it by responsibility: `src/policy/` holds `capabilities.ts`, `mask.ts`, `middleware.ts`. (source: `src/policy/middleware.ts`)
- Put a replaceable boundary in a `port.ts`, and its adapters beside or below it. (source: `src/store/port.ts`, `src/coordination/port.ts`)
- Keep driver types and SQL inside the store adapters and `src/backend/`. Other modules use the `Store` port. (source: `src/backend/postgres.ts`, `docs/superpowers/specs/2026-12-17-storage-backends-design.md`)
- Read `process.env` only in `src/config/env.ts`. Other modules take `env` or `Config` as a parameter. (source: `AGENTS.md`)
- Pass collaborators in a `deps` object, with optional fields for what tests replace (`now`, `fetch`, `runGit`). Wire the real ones in `compose`. (source: `src/scheduler/scheduler.ts`, `src/main.ts`)
- Mark a test-only option as such in its comment, and never set it from `Config` or env. (source: `src/host/actions.ts`)

## Naming

- Name files in `src/` and `tests/` in kebab-case. (source: `src/policy/secret-cache.ts`)
- In `web/src/`, name components and views in PascalCase, and other modules in camelCase. (source: `web/src/components/SkillCard.tsx`, `web/src/lib/agentStatus.ts`)
- Use PascalCase for types and classes, camelCase for functions and variables, and UPPER_SNAKE_CASE for module constants. (source: `src/scheduler/inbound.ts`)
- Put the unit in the name of a number: `timeoutSec`, `memoryMb`, `HTTP_TIMEOUT_MS`, `MEMORY_MAX_BYTES`. (source: `src/sandbox/provider.ts`, `src/mcp/hosted.ts`, `src/memory/memory.ts`)
- Use snake_case for tool names, audit kinds and SQL columns, with `_json` for columns that hold JSON and `_at` for times. (source: `src/store/types.ts`, `src/store/sqlite/migrations/001_init.sql`)
- Name migrations `NNN_name.sql`, numbered in order, one set per adapter. (source: `src/store/sqlite/db.ts`, `src/store/postgres/migrate.ts`)

## Types and style

- Keep TypeScript `strict`. (source: `tsconfig.json`)
- Model variants as string-literal or discriminated unions, not enums. (source: `src/scheduler/schedule.ts`)
- Use double quotes, semicolons and two-space indentation. No formatter enforces this. (source: `src/policy/mask.ts`)
- Give exported functions, types and options a `/** */` comment when their contract is not obvious. Say why, and state limits and failure behaviour. (source: `src/policy/secret-cache.ts`)
- Explain an empty `catch` with a comment that says why ignoring the error is safe. (source: `src/policy/middleware.ts`)

## Async and transactions

- Await or handle every promise. ESLint fails on a floating or misused promise in `src/`. Mark an intentional drop with `void`. (source: `eslint.config.js`, `src/policy/secret-cache.ts`)
- Never put an `await` inside a synchronous SQLite transaction. (source: `AGENTS.md`)
- Put writes that must commit with an audit row in one named operation of `AtomicOps`. (source: `src/store/port.ts`)
- Make a write that can lose a race conditional, and report the loss as a result or a typed error. (source: `src/store/sqlite/atomic.ts`)

## Errors

- Export an error class when a caller has to tell the failure apart, and set its `name`. `BrowserToolError` and the console's `ApiError` do not set it. (source: `src/store/errors.ts`, `src/browser/session.ts`, `web/src/api/client.ts`)
- Branch on the error class, not on its message. The exception is a library that throws a plain `Error`. (source: `src/api/server.ts`, `src/mcp/oauth/login.ts`)
- Translate driver errors into store errors, and drop the driver's detail. (source: `src/store/postgres/errors.ts`)
- Return a refusal that the model should read as a tool result, so the run goes on. (source: `src/policy/middleware.ts`, `src/skills/tools.ts`)
- Answer API errors as `{ "error": "..." }` with secrets masked: 400 for bad input, 404 for a missing row, 409 for a lost or repeated decision. (source: `src/api/server.ts`)
- Fail closed: when a policy check cannot decide, refuse. (source: `src/mcp/hosted.ts`)
- Mask first, then cut. A secret split by the cut no longer matches the mask. (source: `src/scheduler/inbound.ts`)

## Tests

- Run `pnpm typecheck`, `pnpm lint` and `pnpm test` before each commit. (source: `AGENTS.md`)
- Write few tests, only where the logic can break without warning. (source: `AGENTS.md`)
- Use Vitest with `describe` and `it`, and name each case after the behaviour. (source: `tests/schedule.test.ts`)
- Put server tests in `tests/` as `<area>.test.ts`, end-to-end tests in `tests/e2e/` as `<area>.e2e.test.ts`, and shared helpers in `tests/helpers/`. (source: `vitest.config.ts`, `tests/e2e/isolation.e2e.test.ts`)
- Put console tests next to the module they test. (source: `web/vite.config.ts`, `web/src/lib/connections.test.ts`)
- Script the model with `scriptedModel` and use an in-memory store with `memStore`. Only the gateway suite calls a real model. (source: `tests/helpers/scripted-model.ts`, `tests/helpers/store.ts`, `tests/e2e/gateway.e2e.test.ts`)
- Skip a suite whose external service is missing with `describe.runIf` or `describe.skipIf`. (source: `tests/sandbox.test.ts`, `tests/store/postgres.contract.test.ts`)
- Add a case to the contract suite for each new store operation. It runs against SQLite and Postgres. (source: `AGENTS.md`, `tests/store/contract.ts`)
