# deepbots POC Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A control plane in TypeScript where an architect agent creates zero-trust bots, each a LangChain agent with its own Docker sandbox, granted tools and MCP servers, automations, an append-only audit log and OpenTelemetry spans.

**Architecture:** One Node process (the control plane) runs every agent loop and holds every secret. Each bot has one hardened container with no network that only executes commands, and one host folder mounted only into that container. Every tool call passes a policy middleware that writes the audit row synchronously before the tool runs.

**Tech Stack:** Node 24, pnpm, TypeScript strict, vitest, `langchain` ^1.6, `deepagents` 1.17.3, `@langchain/openai`, `@langchain/langgraph` ^1.6, `@langchain/langgraph-checkpoint-sqlite`, `@langchain/mcp-adapters` 2.0.3, `@modelcontextprotocol/server` + `/client` 2.5 + `/node` 2.1, `dockerode` 5, `tar-stream`, `better-sqlite3` ^12, `croner` 11, `hono` + `@hono/node-server`, `@opentelemetry/sdk-node` 0.302, `zod` 4.

**Spec:** `docs/superpowers/specs/2026-12-16-deepbots-poc-design.md`. Read it before any task. Research reports with verified code live in `/private/tmp/claude-504/s/733328673793/scratchpad/research/` (`deepagentsjs.md`, `building-blocks.md`, `bots-automations.md`, `openhands.md`) and smoke code in `.../scratchpad/smoke/` and `.../scratchpad/poc/src/`. Reuse that code where it fits; it ran on this machine.

## Global Constraints

- Code identifiers, comments and commit messages in English. User-facing CLI text in Portuguese (Brasil).
- Model: `new ChatOpenAI({ model: MODEL_NAME, apiKey: OPENAI_API_KEY, configuration: { baseURL: OPENAI_BASE_URL } })`, with `OPENAI_BASE_URL` default `https://ollama.com/v1`. Only `.env.example` is committed. `.env` is in `.gitignore`.
- No module except `src/config/` reads `process.env`. Secrets are only ever referenced as `secret:<name>` and resolved by `resolveSecret`.
- Empty grant = no tools. No `createDeepAgent` anywhere. No general-purpose subagent.
- Sandbox container flags: `NetworkMode: "none"`, `ReadonlyRootfs: true`, `Tmpfs: { "/tmp": "rw,size=64m" }`, `CapDrop: ["ALL"]`, `SecurityOpt: ["no-new-privileges"]`, `PidsLimit: 256`, non-root user `bot` (uid 1000), label `deepbots.bot=<botId>`, single bind `data/bots/<botId>/workspace:/workspace:rw`.
- Bot workspace dir mode `0o700`.
- Defaults: `maxSteps` 50 per run, 4 concurrent automation runs, 5 consecutive failures disable an automation, idle container stop after 30 min, approval expiry 24 h, missed-slot grace 10 min, minimum automation interval 60 000 ms, command timeout 120 s.
- Audit table is append-only (SQLite triggers abort `UPDATE` and `DELETE`). If the audit insert throws, the tool does not run.
- `service.name = deepbots`; every span carries `bot.id`. Exporter endpoint from `OTEL_EXPORTER_OTLP_ENDPOINT` (default `http://localhost:4318`).
- `/mcp/*` binds to `127.0.0.1` only.
- Tests never call the gateway. Docker tests run only when the Docker socket answers (`describe.runIf(await dockerAvailable())`). One optional e2e test runs only with `OPENAI_API_KEY` set.
- Commit after each task with a message `feat(<area>): ...`.

## Review Focus

1. A path with `..`, an absolute path, or a symlink that points outside the bot root, given to any host-side file access. Expected: rejected with `invalid_path`, never read. Owned by Task 3.
2. A model that calls a tool name it was never shown (hallucinated or injected). Expected: denied, audited as `tool_denied`, run continues. Owned by Task 5.
3. A secret value echoed back in tool output, an error message or a git remote URL. Expected: masked as `***` in audit rows and span attributes. Owned by Task 5 (masking) and Task 7 (git).
4. The process restarts while a run waits for approval. Expected: the approval still resumes the run from the SQLite checkpointer. Owned by Task 9.
5. Two runs on the same thread at once (scheduled plus manual). Expected: the second waits; no interleaved messages. Owned by Task 9.

---

## File Structure

```
src/
  config/env.ts            env loading, resolveSecret, docker socket resolution
  store/db.ts              openDb, migrations
  store/schema.sql         all tables and audit triggers
  store/repos.ts           typed repo functions per table
  workspace/workspace.ts   ensureWorkspace, resolveInBotRoot, removeEscapingSymlinks
  sandbox/provider.ts      SandboxProvider interface, SandboxSpec
  sandbox/docker.ts        DockerSandboxProvider, DockerSandbox extends BaseSandbox
  sandbox/Dockerfile       deepbots-sandbox image
  policy/capabilities.ts   Capability parsing and effective policy
  policy/middleware.ts     policyMiddleware (allowlist + audit + span)
  policy/mask.ts           maskSecrets
  telemetry/otel.ts        startTelemetry, BotIdSpanProcessor, withBotContext
  telemetry/genai.ts       GenAiCallbackHandler
  host/actions.ts          HostAction union, HostExecutor, handlers
  host/tools.ts            LangChain tools for host actions
  mcp/hosted.ts            generic MCP servers (http, script tools), Hono route
  mcp/client.ts            per-bot MCPAdapter with filter and token
  bots/model.ts            createModel
  bots/factory.ts          buildBotAgent
  bots/runner.ts           BotRunner (run, resume, thread locks, approvals)
  architect/tools.ts       control-plane tools
  architect/agent.ts       buildArchitect
  scheduler/scheduler.ts   Scheduler
  api/server.ts            Hono app
  cli/main.ts              deepbots CLI
  main.ts                  composition root
tests/
  helpers/scripted-model.ts
  ...one test file per task
docker-compose.yml, otel/collector.yaml, .env.example
```

---

### Task 1: Scaffold, config and secrets

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `.env.example`, `src/config/env.ts`, `tests/config.test.ts`

**Interfaces:**
- Produces:
  - `loadConfig(env?: NodeJS.ProcessEnv): Config` where `Config = { dataDir: string; dbPath: string; modelName: string; openaiBaseUrl: string; apiToken: string; apiPort: number; mcpPort: number; dockerSocket: string; sandboxImage: string; architectRequireApproval: boolean; otlpEndpoint: string }`
  - `resolveSecret(ref: string, env?: NodeJS.ProcessEnv): string` — accepts only `secret:<NAME>` with `NAME` matching `/^[A-Z0-9_]+$/`; reads `env[NAME]`; throws `SecretError` if the ref is malformed or the value is missing.
  - `resolveDockerSocket(env?): string` — `DOCKER_HOST` (strip `unix://`) if set, else first existing of `/var/run/docker.sock`, `~/.orbstack/run/docker.sock`, `~/.docker/run/docker.sock`.

- [ ] **Step 1:** `pnpm init`, add deps from the Tech Stack line plus dev deps `typescript`, `tsx`, `vitest`, `@types/node`, `@types/dockerode`, `@types/better-sqlite3`, `@types/tar-stream`. `"type": "module"`. Scripts: `test` = `vitest run`, `typecheck` = `tsc --noEmit`, `dev` = `tsx src/main.ts`, `cli` = `tsx src/cli/main.ts`. `.env.example` lists `OPENAI_API_KEY=`, `OPENAI_BASE_URL=https://ollama.com/v1`, `MODEL_NAME=`, `DEEPBOTS_API_TOKEN=`, `GITHUB_TOKEN=`, `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`, `ARCHITECT_REQUIRE_APPROVAL=true`, `DOCKER_HOST=`.
- [ ] **Step 2: Write failing tests** in `tests/config.test.ts`:
  - `resolveSecret("secret:GITHUB_TOKEN", { GITHUB_TOKEN: "x" })` returns `"x"`.
  - `resolveSecret("GITHUB_TOKEN", …)`, `resolveSecret("secret:lower", …)` and a missing var each throw `SecretError`.
  - `loadConfig({})` gives `openaiBaseUrl === "https://ollama.com/v1"` and `architectRequireApproval === true`; `loadConfig({ ARCHITECT_REQUIRE_APPROVAL: "false" })` gives `false`.
- [ ] **Step 3:** Run `pnpm test tests/config.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 4:** Implement `src/config/env.ts`.
- [ ] **Step 5:** Run `pnpm test tests/config.test.ts && pnpm typecheck`. Expected: PASS, no type errors.
- [ ] **Step 6:** Commit `feat(config): scaffold project, config and secret refs`.

### Task 2: Store

**Files:**
- Create: `src/store/schema.sql`, `src/store/db.ts`, `src/store/repos.ts`, `tests/store.test.ts`

**Interfaces:**
- Consumes: `Config.dbPath`.
- Produces:
  - `openDb(path: string): Database` (better-sqlite3, `journal_mode = WAL`, runs `schema.sql` idempotently).
  - Tables (columns as listed; `id TEXT PRIMARY KEY` unless noted; JSON columns stored as TEXT):
    - `bots(id, name, purpose, system_prompt, model, subagents_json DEFAULT '[]', created_at)`
    - `grants(bot_id, capability, granted_at, granted_by, PRIMARY KEY(bot_id, capability))`
    - `global_policy(capability PRIMARY KEY, kind CHECK(kind='deny'))`
    - `secret_scopes(secret_name, scope, PRIMARY KEY(secret_name, scope))` — scope is `mcp:<serverId>` or `host.git:<pattern>`
    - `mcp_servers(id, name, kind CHECK(kind IN ('hosted','external')), scope, url, auth_secret_ref, created_at)` — scope `global` or a bot id
    - `mcp_tools(server_id, name, kind CHECK(kind IN ('http','script')), spec_json, PRIMARY KEY(server_id, name))`
    - `mcp_tokens(token PRIMARY KEY, bot_id)`
    - `automations(id, bot_id, enabled, owner, schedule_json, message, tools_allow_json, session, delivery_json, limits_json, next_run_at, last_run_at, consecutive_failures, last_status)`
    - `automation_runs(id, automation_id, claim_key UNIQUE, scheduled_for, status, started_at, finished_at, run_id)`
    - `runs(id, bot_id, thread_id, initiator, status CHECK(status IN ('running','waiting_approval','ok','error','expired','denied')), started_at, finished_at, error)`
    - `approvals(id, run_id, bot_id, tool, args_json, status CHECK(status IN ('pending','approved','rejected','expired')), created_at, decided_at, decided_by)`
    - `audit(seq INTEGER PRIMARY KEY AUTOINCREMENT, ts, bot_id, run_id, actor, initiator, kind, tool, args_json, decision, reason)` with triggers `BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT,'audit is append-only'); END;` and the same for `DELETE`.
  - `repos.ts` exports one object per table with plain functions taking `db` first, for example `bots.create(db, b: NewBot): Bot`, `bots.get(db, id): Bot | undefined`, `grants.list(db, botId): string[]`, `grants.add(db, botId, caps: string[], by: string)`, `grants.remove(db, botId, caps)`, `audit.append(db, e: AuditEntry): number`, `audit.list(db, filter: { botId?: string; limit?: number }): AuditEntry[]`, `runs.start/finish/setStatus`, `approvals.create/decide/listPending/expireOlderThan(db, ms)`, `automations.*`, `automationRuns.claim(db, automationId, scheduledFor): boolean` (INSERT on `claim_key = automationId:floor(scheduledFor/60000)`, returns false on UNIQUE conflict), `mcpServers.*`, `mcpTools.*`, `mcpTokens.issue(db, botId): string` / `mcpTokens.botFor(db, token)`, `secretScopes.allowed(db, secretName, scope): boolean`, `globalPolicy.denies(db): string[]`.
  - `AuditEntry = { ts: string; botId: string | null; runId: string | null; actor: 'bot'|'architect'|'operator'|'scheduler'; initiator: 'manual'|'scheduled'|'architect'; kind: 'tool_call'|'tool_denied'|'tool_result'|'grant'|'revoke'|'approval'|'host_action'|'run_start'|'run_end'; tool?: string; args?: unknown; decision?: string; reason?: string }`

- [ ] **Step 1: Write failing tests:** `audit.append` then `db.prepare('UPDATE audit SET reason = ?').run('x')` throws `/append-only/`; same for `DELETE`. `automationRuns.claim(db, 'a1', t)` returns true, second call with `t + 30_000` (same minute) returns false, `t + 60_000` returns true. `grants.add` then `grants.list` returns the capabilities sorted. `openDb` twice on the same file does not throw.
- [ ] **Step 2:** Run `pnpm test tests/store.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement schema, `openDb`, repos.
- [ ] **Step 4:** Run tests and typecheck. Expected: PASS.
- [ ] **Step 5:** Commit `feat(store): sqlite schema with append-only audit`.

### Task 3: Workspace isolation

**Files:**
- Create: `src/workspace/workspace.ts`, `tests/workspace.test.ts`

**Interfaces:**
- Produces:
  - `ensureWorkspace(dataDir: string, botId: string): Promise<string>` — creates `<dataDir>/bots/<botId>/workspace` with mode `0o700`, returns the absolute real path. `botId` must match `/^[a-z0-9-]{1,40}$/` or it throws.
  - `resolveInBotRoot(root: string, p: string): Promise<string>` — `p` is either `/workspace/...` (container view) or relative. Maps to `root`, then `realpath`s the deepest existing ancestor and checks the result starts with `root + sep`. Throws `PathError` with `code: 'invalid_path'` otherwise.
  - `removeEscapingSymlinks(root: string): Promise<string[]>` — walks `root`, deletes every symlink whose resolved target is outside `root`, returns deleted paths.

- [ ] **Step 1: Write failing tests** (use a temp dir):
  - `ensureWorkspace` result has `stat.mode & 0o777 === 0o700`; `ensureWorkspace(dir, "../x")` throws.
  - `resolveInBotRoot(root, "/workspace/a/b.txt")` returns `join(root, "a/b.txt")` even when `a/` does not exist yet.
  - `resolveInBotRoot(root, "../other/x")`, `resolveInBotRoot(root, "/etc/passwd")` throw `invalid_path`.
  - A symlink `root/link -> <otherBotRoot>`: `resolveInBotRoot(root, "/workspace/link/secret.txt")` throws `invalid_path` (Review Focus 1).
  - `removeEscapingSymlinks` deletes that link and keeps a link `root/ok -> root/a`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(workspace): per-bot root with realpath guard`.

### Task 4: Docker sandbox

**Files:**
- Create: `src/sandbox/provider.ts`, `src/sandbox/docker.ts`, `src/sandbox/Dockerfile`, `tests/sandbox.test.ts`, `tests/helpers/docker.ts`

**Interfaces:**
- Consumes: `resolveDockerSocket`, `ensureWorkspace`, `resolveInBotRoot`.
- Produces:
  - `type SandboxSpec = { botId: string; workspaceRoot: string; image: string; memoryMb: number; cpus: number; network: "none" }`
  - `interface SandboxProvider { get(spec: SandboxSpec): Promise<BotSandbox>; stop(botId: string): Promise<void>; destroy(botId: string): Promise<void>; stopIdle(olderThanMs: number): Promise<string[]> }`
  - `type BotSandbox = BaseSandbox & { readonly botId: string }` (from `deepagents`).
  - `class DockerSandboxProvider implements SandboxProvider` — `constructor(opts: { socketPath: string; commandTimeoutSec: number })`. `get` finds the container by label `deepbots.bot=<botId>` or creates it with the Global Constraints flags, starts it, returns a `DockerSandbox`.
  - `class DockerSandbox extends BaseSandbox` — `execute(cmd)` runs `["timeout", "-s", "KILL", String(sec), "bash", "-lc", cmd]` as user `bot`, `Tty: false`, demux with `docker.modem.demuxStream`, output capped at 200 000 bytes; `uploadFiles` / `downloadFiles` write and read through `resolveInBotRoot` on the host path (not the Docker copy API, which fails on read-only rootfs).
  - `tests/helpers/docker.ts`: `dockerAvailable(): Promise<boolean>`.
  - `Dockerfile`: `debian:bookworm-slim`, installs `bash coreutils grep findutils gawk git python3 nodejs ca-certificates`, `useradd -u 1000 -m bot`, `mkdir /workspace && chown bot /workspace`, `USER bot`, `WORKDIR /workspace`, `CMD ["sleep","infinity"]`. Build script `pnpm sandbox:build` = `docker build -t deepbots-sandbox:dev src/sandbox`.

- [ ] **Step 1: Write failing tests** (`describe.runIf(dockerAvailable)`), two bots A and B with temp workspaces:
  - `execute("echo hi")` returns `{ output: "hi\n", exitCode: 0 }`.
  - `execute("curl -sS https://example.com || getent hosts example.com")` exits non-zero (no network).
  - `execute("touch /etc/x")` exits non-zero (read-only rootfs); `execute("touch /workspace/x")` exits 0 and the file exists on the host in A's root.
  - `execute("ls /")` for A does not list any path containing B's id; `execute("cat /proc/1/environ")` output contains no `OPENAI_API_KEY`.
  - `execute("sleep 5")` with `commandTimeoutSec: 1` returns a non-zero exit within 3 s.
  - deepagents helpers work: `await sb.write("/workspace/n.txt", "a\nb\n")`, `await sb.read("/workspace/n.txt")` contains `b`, `await sb.grep("b", "/workspace")` finds it.
  - `uploadFiles([["/workspace/../../etc/passwd", …]])` returns `error: "invalid_path"`.
  - `destroy(botId)` removes the container; a later `get` creates a new one and the workspace file is still there.
- [ ] **Step 2:** `pnpm sandbox:build`, then run tests. Expected: FAIL.
- [ ] **Step 3:** Implement provider and sandbox. Start from `scratchpad/smoke/sandbox.ts` and `smoke/docker-backend.ts`.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(sandbox): hardened docker sandbox per bot`.

### Task 5: Capabilities and policy middleware

**Files:**
- Create: `src/policy/capabilities.ts`, `src/policy/mask.ts`, `src/policy/middleware.ts`, `tests/helpers/scripted-model.ts`, `tests/policy.test.ts`

**Interfaces:**
- Consumes: `audit.append`, `Database`.
- Produces:
  - `type Capability = string`. `parseCapability(c: string): ParsedCapability` where `ParsedCapability = { kind: 'fs.read'|'fs.write'|'shell'|'todo'|'subagents' } | { kind: 'host.git'; pattern: string } | { kind: 'mcp'; serverId: string; tool: string /* '*' allowed */ } | { kind: 'approval'; tool: string }`. Throws `CapabilityError` on anything else.
  - `effectiveCapabilities(input: { grant: Capability[]; toolsAllow?: Capability[]; globalDeny: Capability[] }): Capability[]` — `grant ∩ toolsAllow` (if given) minus every capability matched by `globalDeny`. `mcp:<s>/*` in deny removes every tool of `s`. `fs.write` without `fs.read` is dropped.
  - `toolNamesFor(caps: Capability[]): Set<string>` for built-ins: `fs.read` → `ls, read_file, glob, grep`; `fs.write` → `write_file, edit_file`; `shell` → `execute`; `todo` → `write_todos`; `subagents` → `task`; `host.git:*` → `git_clone, git_pull`. MCP tool names are added by the factory.
  - `maskSecrets(value: unknown, secrets: string[]): unknown` — deep-replaces every occurrence of each secret (length ≥ 4) in strings with `***`.
  - `policyMiddleware(opts: { db: Database; botId: string; runId: () => string; initiator: AuditEntry['initiator']; allowed: ReadonlySet<string>; secrets: () => string[]; tracer?: Tracer }): AgentMiddleware` — name `"DeepbotsPolicy"`. `wrapModelCall` drops tools not in `allowed`. `wrapToolCall`: if not allowed, append `tool_denied` and return `ToolMessage({ status: "error", content: "Error: <name> is not available to this bot." })`; if allowed, append `tool_call` (masked args) **before** calling the handler, then `tool_result` with `decision: 'ok' | 'error'`, inside an `execute_tool` span with `gen_ai.tool.name`, `bot.id`. If `audit.append` throws, return an error `ToolMessage` and do not call the handler.
  - `tests/helpers/scripted-model.ts`: `scriptedModel(turns: Array<{ toolCalls?: Array<{ name: string; args: object }>; text?: string }>): BaseChatModel` — returns one `AIMessage` per call in order, `bindTools` returns itself, records the `tools` names seen on each call in `.seenTools: string[][]`.

- [ ] **Step 1: Write failing tests:**
  - `effectiveCapabilities({ grant: ['fs.read','shell','mcp:s1/a','mcp:s1/b'], toolsAllow: ['fs.read','mcp:s1/a'], globalDeny: [] })` equals `['fs.read','mcp:s1/a']`; with `globalDeny: ['mcp:s1/*']` equals `['fs.read']`; `grant: ['fs.write']` gives `[]`.
  - `parseCapability('fs.exec')` throws.
  - `maskSecrets({ a: 'token=abcd1234 ok' }, ['abcd1234'])` equals `{ a: 'token=*** ok' }`.
  - Agent test: `createAgent({ model: scriptedModel([{ toolCalls: [{name:'execute',args:{command:'ls'}},{name:'write_file',args:{}},{name:'task',args:{}},{name:'write_todos',args:{}}] }, { text: 'done' }]), tools: [echoTool], middleware: [policyMiddleware({ allowed: new Set(['echo']), … })] })`. Expect: run ends with `'done'`; `seenTools[0]` equals `['echo']`; `audit.list` has 4 rows `kind: 'tool_denied'` with those names (acceptance 1, Review Focus 2).
  - Agent test: allowed `echo` called with `{ text: 'abcd1234' }` and secrets `['abcd1234']` → `tool_call` row `args_json` contains `***`, not the secret (Review Focus 3).
  - Audit failure: a db stub whose `audit.append` throws → the tool spy is never called.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Start from `scratchpad/poc/src/zero-trust.ts` (`allowlistMiddleware`).
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(policy): capabilities, masking and policy middleware`.

### Task 6: Telemetry

**Files:**
- Create: `src/telemetry/otel.ts`, `src/telemetry/genai.ts`, `docker-compose.yml`, `otel/collector.yaml`, `tests/telemetry.test.ts`

**Interfaces:**
- Produces:
  - `startTelemetry(cfg: { endpoint: string; exporter?: SpanExporter }): { tracer: Tracer; shutdown(): Promise<void> }` — `NodeSDK` with `service.name = deepbots`, `OTLPTraceExporter({ url: endpoint + '/v1/traces' })` unless `exporter` given (tests pass `InMemorySpanExporter`), plus `BotIdSpanProcessor`.
  - `withBotContext<T>(botId: string, runId: string, fn: () => Promise<T>): Promise<T>` — sets a context key; `BotIdSpanProcessor.onStart` copies it to `bot.id` and `deepbots.run_id` on every span.
  - `class GenAiCallbackHandler extends BaseCallbackHandler` — `handleChatModelStart/End` emit a `chat <model>` span with `gen_ai.operation.name=chat`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`. The runner opens the `invoke_agent <botName>` span (Task 9).
  - `docker-compose.yml`: service `otel-collector` (`otel/opentelemetry-collector-contrib:0.167.0`, ports 4317 and 4318, volume `./otel:/etc/otelcol-contrib`, `./data/otel:/data`); service `jaeger` (`jaegertracing/jaeger:2.23.0`, port 16686, `profiles: ["ui"]`). Collector exports to `file` (`/data/traces.jsonl`), `debug`, and `otlp/jaeger` (`jaeger:4317`, used when the ui profile is up; tolerate failure with `sending_queue`).
- [ ] **Step 1: Write failing test:** with `InMemorySpanExporter`, `withBotContext('b1','r1', async () => tracer.startActiveSpan('x', s => s.end()))` → exported span has `bot.id = 'b1'`. A fake chat model run with `GenAiCallbackHandler` produces a span with `gen_ai.operation.name = 'chat'`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Start from `scratchpad/smoke/telemetry.ts` and `building-blocks.md` §3–4.
- [ ] **Step 4:** Run tests. Then `docker compose up -d otel-collector` and `docker compose config` succeed. Expected: PASS, collector container healthy (`docker compose ps`).
- [ ] **Step 5:** Commit `feat(telemetry): otel sdk, bot.id processor, collector compose`.

### Task 7: Host actions

**Files:**
- Create: `src/host/actions.ts`, `src/host/tools.ts`, `tests/host.test.ts`

**Interfaces:**
- Consumes: `resolveInBotRoot`, `removeEscapingSymlinks`, `resolveSecret`, `secretScopes.allowed`, `audit.append`, `maskSecrets`.
- Produces:
  - `type HostAction = { type: 'git_clone'; botId: string; url: string; dir?: string } | { type: 'git_pull'; botId: string; dir: string }`
  - `type HostResult = { ok: boolean; output: string }`
  - `class HostExecutor { constructor(deps: { db: Database; dataDir: string; env: NodeJS.ProcessEnv; runGit?: (args: string[], opts: { cwd: string; env: Record<string,string> }) => Promise<HostResult> }); run(action: HostAction, ctx: { patterns: string[]; runId: string; initiator: AuditEntry['initiator'] }): Promise<HostResult> }` — handler map keyed by `type`. `git_clone`: URL must be `https://`, host+path must match one of `ctx.patterns` (glob, e.g. `github.com/acme/*`); token = `resolveSecret` of the first secret whose scope `host.git:<pattern>` is allowed; runs `git -c credential.helper= -c 'credential.helper=!f() { echo username=x-access-token; echo password=$DEEPBOTS_GIT_TOKEN; }; f' clone --depth 1 <url> <dest>` with `DEEPBOTS_GIT_TOKEN` only in the child env; dest via `resolveInBotRoot`; then `removeEscapingSymlinks`. Appends one `host_action` audit row with masked output.
  - `hostTools(executor: HostExecutor, ctx: () => { botId; patterns; runId; initiator }): StructuredTool[]` — `git_clone({ url, dir? })`, `git_pull({ dir })`.
- [ ] **Step 1: Write failing tests** (inject a fake `runGit` that records args/env and creates the dest dir with a `.git/config` containing the remote URL):
  - URL `https://github.com/other/repo` with patterns `['github.com/acme/*']` → `ok: false`, `runGit` not called.
  - Allowed URL → `runGit` env has `DEEPBOTS_GIT_TOKEN`, args contain no token, dest is inside the bot root; `.git/config` content does not contain the token; audit row has `kind: 'host_action'` (acceptance 3, Review Focus 3).
  - `dir: '../x'` → `ok: false`.
  - The recorded git args start with `['-c','credential.helper=','-c']` and the helper string reads the password from `$DEEPBOTS_GIT_TOKEN`, never a literal token.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(host): git actions as data with per-bot root`.

### Task 8: MCP, hosted and client

**Files:**
- Create: `src/mcp/hosted.ts`, `src/mcp/client.ts`, `tests/mcp.test.ts`

**Interfaces:**
- Consumes: `mcpServers`, `mcpTools`, `mcpTokens`, `secretScopes`, `resolveSecret`, `DockerSandboxProvider` (for `script` tools, an ephemeral container with the same flags and no workspace mount).
- Produces:
  - `type HttpToolSpec = { method: 'GET'|'POST'|'PUT'|'DELETE'; urlTemplate: string; headers?: Record<string,string /* literal or secret:NAME */>; inputSchema: JSONSchema; allowedHosts: string[] }`
  - `type ScriptToolSpec = { code: string /* JS, reads JSON from stdin, writes result to stdout */; inputSchema: JSONSchema; timeoutSec: number }`
  - `mountHostedMcp(app: Hono, deps): void` — route `ALL /mcp/:serverId`. Auth: `Authorization: Bearer <mcp token>` → `botId` via `mcpTokens.botFor`; reject 401 otherwise. Per request, build a fresh MCP SDK v2 server with only the tools of `serverId` that the bot's effective capabilities allow (`mcp:<serverId>/<tool>` or `/*`). Server scope must be `global` or equal to `botId`. `http` tool: render `urlTemplate` with input, check host in `allowedHosts`, resolve `secret:` headers only if `secretScopes.allowed(name, 'mcp:'+serverId)`, fetch, return text (max 100 000 chars). `script` tool: run `node -e <code>` in an ephemeral sandbox with stdin = JSON input.
  - `buildBotMcpTools(deps: { db; botId; caps: Capability[]; mcpBaseUrl: string }): Promise<{ tools: StructuredTool[]; nameToCap: Map<string, Capability>; close(): Promise<void> }>` — one `MCPAdapter` with only the servers cited by `caps`; hosted servers get `{ url: mcpBaseUrl + '/mcp/' + id, headers: { Authorization: 'Bearer ' + token } }`; external servers get `url` and the resolved `auth_secret_ref` header. Filters `listTools()` to granted names (`<serverId>_<tool>`), and `beforeToolCall` throws for anything else.
- [ ] **Step 1: Write failing tests** (start the Hono app on `127.0.0.1:0`):
  - Global hosted server `s1` with tools `a` and `b`. Bot A caps `['mcp:s1/a']`, bot B caps `[]`. `buildBotMcpTools` for A lists exactly `['s1_a']`; for B lists `[]` (acceptance 4).
  - `add_mcp_tool` style insert of tool `c` into `s1`, then A with `mcp:s1/*` sees `s1_c` on the next `buildBotMcpTools` without restart.
  - A raw MCP request with no token → 401; with B's token calling `a` → tool not found.
  - `http` tool with header `secret:GITHUB_TOKEN` but no scope row → error result, no fetch made (spy on fetch).
  - Server scoped to bot A is invisible to B even with `mcp:<id>/*`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Start from `scratchpad/smoke/mcp.ts` (v2 per-request server factory).
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(mcp): hosted generic servers and per-bot client`.

### Task 9: Bot factory and runner

**Files:**
- Create: `src/bots/model.ts`, `src/bots/factory.ts`, `src/bots/runner.ts`, `tests/runner.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `createModel(cfg: Config, override?: string): BaseChatModel` — `ChatOpenAI` per Global Constraints.
  - `type Subagent = { name: string; description: string; systemPrompt: string; capabilities: Capability[] }`
  - `buildBotAgent(deps: FactoryDeps, input: { bot: Bot; caps: Capability[]; runId: string; initiator }): Promise<{ agent: ReactAgent; close(): Promise<void> }>` where `FactoryDeps = { db; cfg; sandboxes: SandboxProvider; host: HostExecutor; model: (override?: string) => BaseChatModel; checkpointer: BaseCheckpointSaver; tracer: Tracer }`. Middleware order: `createPatchToolCallsMiddleware()`, then per capability: `fs.*` / `shell` → `createFilesystemMiddleware({ backend: sandbox, tools: [...] })` (sandbox from `sandboxes.get` only if any fs or shell capability); `todo` → `todoListMiddleware()`; `subagents` → `createSubAgentMiddleware({ defaultModel, defaultTools: [], subagents: <each subagent built with its own caps ∩ parent caps>, generalPurposeAgent: false })`; `approval:*` → `humanInTheLoopMiddleware({ interruptOn: { <tool>: true } })`; last `policyMiddleware`. Tools: host tools if `host.git:*`, MCP tools from `buildBotMcpTools`. `.withConfig({ recursionLimit: maxSteps * 2 })`.
  - `class BotRunner { constructor(deps: FactoryDeps); run(botId: string, input: { message: string; threadId?: string; session?: 'main'|'isolated'; initiator: 'manual'|'scheduled'|'architect'; toolsAllow?: Capability[] }): Promise<RunOutcome>; resume(approvalId: string, decision: 'approve'|'reject', by: string): Promise<RunOutcome>; expireApprovals(now?: number): Promise<number> }`
  - `type RunOutcome = { runId: string; status: 'ok'|'error'|'waiting_approval'|'expired'; reply?: string; approvalId?: string }`
  - Thread ids: `main` → `bot:<id>:main`; `isolated` → `bot:<id>:<runId>`. A per-thread promise chain serializes runs on the same thread (Review Focus 5).
  - On interrupt (result has `__interrupt__`), insert `approvals` row, set run `waiting_approval`, return `approvalId`. `resume` invokes the same thread with `new Command({ resume: { decisions: [{ type: decision }] } })` (shape per `deepagentsjs.md` §4).
  - Each run is wrapped in `withBotContext` and an `invoke_agent <bot.name>` span; appends `run_start` and `run_end` audit rows.
  - Checkpointer: `SqliteSaver.fromConnString(cfg.dataDir + '/checkpoints.sqlite')`.
- [ ] **Step 1: Write failing tests** (scripted model, fake `SandboxProvider` returning an in-memory `BaseSandbox` stub, real SQLite in a temp dir):
  - Bot with `[]` caps: `seenTools[0]` is `[]`.
  - Bot with `['fs.read']`: `seenTools[0]` sorted equals `['glob','grep','ls','read_file']`.
  - Bot with `['shell','approval:execute']`: first run returns `waiting_approval`; `approvals.listPending` has one row; build a **new** `BotRunner` on the same db and checkpoint file, `resume(id,'approve')` → `ok` and the sandbox stub saw the command (Review Focus 4).
  - `expireApprovals(now + 25h)` turns a pending approval into `expired` and its run into `expired`.
  - Two `run` calls on `main` at once with a slow scripted model: the second `run_start` audit row comes after the first `run_end` (Review Focus 5).
  - Subagent with caps `['shell']` under a parent with `['fs.read','subagents']`: build throws `CapabilityError`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(bots): zero-trust factory and runner with approvals`.

### Task 10: Architect

**Files:**
- Create: `src/architect/tools.ts`, `src/architect/agent.ts`, `tests/architect.test.ts`

**Interfaces:**
- Consumes: repos, `BotRunner`, `parseCapability`, `ensureWorkspace`.
- Produces:
  - `architectTools(deps): StructuredTool[]` with names and zod schemas: `list_capabilities({})`, `create_bot({ name, purpose, systemPrompt, model? })` (id = slug of name + 4 random chars, zero grants), `grant({ botId, capabilities: string[] })`, `revoke({ botId, capabilities })`, `set_subagents({ botId, subagents: Subagent[] })`, `create_mcp_server({ name, scope })`, `add_mcp_tool({ serverId, name, kind, spec })`, `connect_mcp_server({ name, url, authSecretRef?, scope })`, `create_automation({ botId, schedule, message, toolsAllow?, session?, delivery? })`, `pause_automation({ id })`, `delete_automation({ id })`, `run_bot({ botId, message })`. Every capability string goes through `parseCapability`. Every call appends audit with `actor: 'architect'`.
  - `APPROVAL_GATED = ['grant','set_subagents','create_mcp_server','add_mcp_tool','connect_mcp_server','create_automation']`.
  - `buildArchitect(deps, cfg): ReactAgent` — `createAgent` with only `architectTools`, `humanInTheLoopMiddleware({ interruptOn })` for `APPROVAL_GATED` when `cfg.architectRequireApproval`, then `policyMiddleware` with `botId: 'architect'`. The architect runs through the same thread/approval path as bots: `BotRunner` treats the reserved id `architect` by calling `buildArchitect` instead of `buildBotAgent`.
  - System prompt in `src/architect/prompt.md`: explains zero trust, the capability grammar, that global MCP servers are catalog only, and to ask the operator before granting `shell` or `host.git`.
- [ ] **Step 1: Write failing tests** (scripted model):
  - Architect calls `create_bot` then `grant({ capabilities: ['shell'] })` → run returns `waiting_approval`; `grants.list` is still empty; after `resume(approve)` it is `['shell']`; audit has `approval` rows for request and decision (acceptance 6).
  - `grant` with `'fs.exec'` returns a tool error and no row.
  - With `architectRequireApproval: false`, `grant` applies at once.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(architect): control-plane agent with gated tools`.

### Task 11: Scheduler

**Files:**
- Create: `src/scheduler/scheduler.ts`, `tests/scheduler.test.ts`

**Interfaces:**
- Consumes: `automations`, `automationRuns.claim`, `BotRunner.run`.
- Produces:
  - `type Schedule = { kind: 'at'; at: string } | { kind: 'every'; everyMs: number } | { kind: 'cron'; expr: string; tz: string } | { kind: 'event'; source: string }`
  - `nextRunAt(s: Schedule, after: number): number | null` — `croner` for cron, `null` for a past `at` already run and for `event`.
  - `validateSchedule(s): void` — throws for `everyMs < 60000`, a cron that fires more than once per minute, and `kind: 'event'` ("não implementado").
  - `class Scheduler { constructor(deps: { db; runner: BotRunner; now?: () => number; maxConcurrent?: number; graceMs?: number }); tick(): Promise<void>; start(): void; stop(): void }` — `tick` selects enabled automations with `next_run_at <= now`; if `now - next_run_at > graceMs` mark the slot `skipped` and advance; else `claim`, run with `initiator: 'scheduled'`, `toolsAllow`, `session`; update `consecutive_failures` (reset on `ok`), disable at 5; post `delivery.url` with `{ automationId, runId, status, reply }` when `mode: 'webhook'`; one-shot `at` disables after run. `start` = `setTimeout` loop of at most 60 s.
- [ ] **Step 1: Write failing tests** (fake clock, fake runner):
  - `every 60000` created at t0; `tick` at t0+60s runs once; a second `Scheduler` instance (simulated restart) `tick` at the same time does not run again (acceptance 5).
  - Automation due at t0+60s, process "down" until t0+5min (grace 10 min): one run for the latest slot, none for intermediate slots.
  - Due 20 min ago: zero runs, status `skipped`, `next_run_at` in the future.
  - Runner fails 5 times → `enabled = 0`.
  - `validateSchedule({ kind: 'every', everyMs: 1000 })` throws.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(scheduler): sqlite-claimed automations`.

### Task 12: API, CLI and composition root

**Files:**
- Create: `src/api/server.ts`, `src/cli/main.ts`, `src/main.ts`, `tests/api.test.ts`, `README.md`

**Interfaces:**
- Consumes: everything.
- Produces:
  - `buildApp(deps): Hono` — operator routes under `/api` require `Authorization: Bearer <DEEPBOTS_API_TOKEN>`: `POST /api/architect/chat { message, threadId? }`, `GET /api/bots`, `GET /api/bots/:id` (bot + grants), `POST /api/bots/:id/run { message, session? }`, `GET /api/approvals`, `POST /api/approvals/:id { decision }`, `GET /api/audit?botId=&limit=`, `GET /api/automations`, `POST /api/policy/deny { capability }`, `POST /api/secrets/:name/scopes { scope }`. Hosted MCP mounted by `mountHostedMcp` on a second server bound to `127.0.0.1:<mcpPort>`.
  - `src/main.ts`: `loadConfig`, `openDb`, `startTelemetry`, providers, `BotRunner`, `Scheduler.start()`, both servers, `stopIdle` every 5 min, graceful shutdown.
  - CLI `deepbots` (plain `process.argv` parsing or `commander`): `architect "<msg>"`, `bots`, `bot <id>`, `run <id> "<msg>"`, `approvals`, `approve <id>`, `reject <id>`, `audit [--bot id]`, `automations`, `deny <capability>`, `secret-scope <name> <scope>`. Reads `DEEPBOTS_URL` (default `http://localhost:<apiPort>`) and token.
  - `README.md`: setup (`pnpm i`, `pnpm sandbox:build`, `cp .env.example .env`, `docker compose up -d`, optional `--profile ui`), the capability grammar table, and the demo script from Task 13.
- [ ] **Step 1: Write failing tests:** no token → 401 on `/api/bots`; with token and a fake runner, `POST /api/bots/x/run` returns the runner outcome; `POST /api/approvals/:id` calls `runner.resume`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `pnpm test && pnpm typecheck`. Expected: all PASS.
- [ ] **Step 5:** Commit `feat(api): http api, cli and composition root`.

### Task 13: Acceptance and demo

**Files:**
- Create: `tests/e2e/isolation.e2e.test.ts`, `tests/e2e/gateway.e2e.test.ts`, `scripts/demo.md`, `scripts/demo-repo/` (tiny Python project with `unittest` tests, no dependencies)

- [ ] **Step 1:** `isolation.e2e.test.ts` (Docker only, scripted model, full `main` composition): bot A with `['fs.read','fs.write','shell']` writes a file; bot A creates `ln -s /workspace/../.. x` and a host `read_file('/workspace/x/...')` is refused; bot B's container `ls /workspace` does not show A's file (acceptance 2). After a run, `docker inspect` of A shows `NetworkMode: none`, `ReadonlyRootfs: true`, one mount.
- [ ] **Step 2:** `gateway.e2e.test.ts` (`describe.runIf(process.env.OPENAI_API_KEY)`): real model, bot with `['fs.read']` asked to "list files, run ls and delegate to a subagent" → audit has no `tool_call` row for `execute` or `task`.
- [ ] **Step 3:** Telemetry check (acceptance 7): with `docker compose --profile ui up -d`, run one scripted bot; assert `data/otel/traces.jsonl` contains spans named `invoke_agent`, `chat`, `execute_tool`, each with `bot.id`.
- [ ] **Step 4:** `scripts/demo.md`: operator steps for acceptance 8 with the gateway: ask the architect to create a bot that clones the demo repo (pushed by the operator to an allowed GitHub path), runs `python3 -m unittest` in the sandbox and summarizes; approve the grants; create a daily `cron` automation; show the audit and the Jaeger trace.
- [ ] **Step 5:** Run `pnpm test`. Expected: PASS (gateway test skipped without key).
- [ ] **Step 6:** Commit `test(e2e): acceptance suite and demo script`.
