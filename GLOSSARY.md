# Glossary

The domain words of deepbots, as the code uses them. Use these names in code, docs and issues. Each entry ends with the file that defines it.

## Actors

**Bot**: an agent with its own name, prompt, model, grant, workspace and sandbox. It starts with no capability. (`src/store/types.ts`, `src/bots/factory.ts`)

**Architect**: the agent that creates and configures bots through control-plane tools. It has the reserved id `architect`, holds no grant, and has no shell, filesystem or network. (`src/architect/agent.ts`, `src/architect/prompt.md`)

**Operator**: the human who holds the API token, decides approvals and skills, and sets global denies and secret scopes. (`src/api/server.ts`, `PRODUCT.md`)

**Subagent**: a helper agent declared on a bot and called through the `task` tool. Its capabilities must sit inside the parent bot's grant. (`src/bots/factory.ts`)

**Actor**: who an audit row is attributed to: `bot`, `architect`, `operator` or `scheduler`. (`src/store/types.ts`)

**Initiator**: what started a run: `manual`, `scheduled` or `architect`. Not the same as the actor. (`src/store/types.ts`)

## Policy

**Capability**: a string that unlocks tools or gates one, such as `fs.read`, `host.git:<pattern>`, `mcp:<serverId>/<tool>` or `approval:<tool>`. (`src/policy/capabilities.ts`)

**Grant**: the list of capabilities stored for one bot. An empty grant allows nothing. (`src/policy/capabilities.ts`, `src/store/port.ts`)

**Global deny**: the operator's list of capabilities refused to every bot. It wins over any grant. (`src/policy/capabilities.ts`, `src/api/server.ts`)

**toolsAllow**: a list of capabilities on an automation that narrows the bot's grant for its runs. It never widens it; an empty list means no narrowing. (`src/policy/capabilities.ts`, `src/scheduler/scheduler.ts`)

**Effective capabilities**: what a run may use: the grant intersected with `toolsAllow`, minus the global deny. (`src/policy/capabilities.ts`)

**Gate**: an `approval:<tool>` entry in the grant. The named tool waits for a human decision before each call. (`src/bots/factory.ts`)

**Denial rule**: the reason a tool call was refused, such as `not_granted` or `global_deny:<capability>`. (`src/policy/simulate.ts`)

**Policy simulation**: a read-only computation of what a grant allows, with optional what-if changes that are never saved. (`src/policy/simulate.ts`)

## Runs

**Run**: one execution of a bot or the architect, with a status of `running`, `waiting_approval`, `ok`, `error`, `expired` or `denied`. (`src/store/types.ts`, `src/bots/runner.ts`)

**Segment**: one invocation of the agent inside a run. A run that waits for approval has one segment before the pause and another after the resume. (`src/bots/runner.ts`)

**Thread**: the conversation history a run reads and writes, with an id that starts with `bot:<botId>:`. Runs on one thread execute one at a time. (`src/bots/runner.ts`)

**Session**: which thread a run uses: `main` is the bot's persistent conversation, `isolated` is a new thread for that run. (`src/bots/runner.ts`)

**Approval**: a pending human decision on a tool call. The run waits until it is approved, rejected or expired (after 24 hours). (`src/store/types.ts`, `src/bots/runner.ts`)

**Sweep**: the startup pass that closes runs a previous process left unfinished. (`src/bots/recovery.ts`)

## Automations

**Automation**: a stored message that runs a bot on a schedule, with its own `toolsAllow`, session and delivery. (`src/store/types.ts`, `src/scheduler/scheduler.ts`)

**Schedule**: when an automation fires: `at`, `every`, `cron` or `event`. (`src/scheduler/schedule.ts`)

**Slot**: one due time of a scheduled automation, with minute granularity. (`src/scheduler/scheduler.ts`)

**Claim**: the unique key that reserves a slot or an inbound event, so it runs at most once. (`src/store/types.ts`, `src/store/port.ts`)

**Settle**: to record the final outcome of an automation run and update the failure counter. A settled run may then be delivered. (`src/scheduler/scheduler.ts`)

**Delivery**: the outbound webhook that carries an automation run's reply. (`src/scheduler/scheduler.ts`)

**Hook**: the signed inbound route `POST /hooks/<automationId>` that starts an `event` automation. (`src/scheduler/inbound.ts`)

**NO_REPLY**: the exact reply that tells the scheduler to skip the delivery and audit the silence. (`src/scheduler/scheduler.ts`)

## Execution and tools

**Sandbox**: the bot's long-lived container, with no network and a read-only root filesystem. (`src/sandbox/provider.ts`)

**Workspace**: the bot's own host directory, `<dataDir>/bots/<botId>/workspace`, and the only bind mount of its sandbox. (`src/workspace/workspace.ts`, `src/sandbox/provider.ts`)

**Host action**: a serializable command the host runs for a bot, `git_clone` or `git_pull`. (`src/host/actions.ts`)

**Hosted MCP server**: an MCP server deepbots serves itself on 127.0.0.1, whose tools are of kind `http` or `script`. (`src/mcp/hosted.ts`)

**External MCP server**: an MCP server reached by URL, with auth `none`, `secret` or `oauth`. Its tool list is not stored. (`src/mcp/client.ts`, `src/architect/tools.ts`)

**Server scope**: which bots may be granted an MCP server: `global` or one bot id. A global server is only a catalog entry, not a grant. (`src/mcp/hosted.ts`, `src/architect/prompt.md`)

**Memory**: the notes a bot keeps across runs, stored on the host outside its workspace and shown to it as data. (`src/memory/memory.ts`)

**Skill**: a reusable procedure in text that a bot proposes and only the operator activates. It never grants a capability. (`src/skills/tools.ts`, `src/store/types.ts`)

## Secrets

**Secret reference**: `secret:<NAME>`, the form a secret takes in configuration. The host resolves it to the value. (`src/config/env.ts`)

**Secret scope**: a permission for one secret to be used in one place: `host.git:<pattern>`, `mcp:<serverId>` or `hook:<automationId>`. (`src/api/server.ts`, `src/store/port.ts`)

**Masking**: replacing every known secret value in a text with `***`. (`src/policy/mask.ts`)

**Secret cache**: the process-wide list of known secret values that masking uses. (`src/policy/secret-cache.ts`)

**Seal**: to encrypt an OAuth value with `DEEPBOTS_OAUTH_KEY` before it reaches the store. (`src/mcp/oauth/seal.ts`)

## Storage

**Audit**: the append-only log of what bots, the architect, the operator and the scheduler did. (`src/store/types.ts`, `src/store/sqlite/migrations/001_init.sql`)

**Store**: the async port to the database, with one repository per aggregate plus the atomic operations. (`src/store/port.ts`)

**Atomic operation**: a named store operation whose writes and audit rows land together or not at all. (`src/store/port.ts`)

**Backend**: one database and what is built on it: store, checkpointer and coordination. (`src/backend/backend.ts`)

**Checkpointer**: the LangGraph saver that keeps thread state, so a paused run can resume in a new process. (`src/backend/backend.ts`, `src/bots/runner.ts`)

**Coordination**: the port for per-thread locks and rate windows. (`src/coordination/port.ts`)

**Feed**: the audit rows in an order a live reader can follow without missing one. (`src/store/port.ts`)

**Feed cursor**: an opaque position in the feed. Its format depends on the backend. (`src/store/port.ts`)

**Replica**: one deepbots process, named by `replicaId`. (`src/config/env.ts`)

**Role**: what a process does: `all`, `api` or `worker`. Both backends accept only `all` today. (`src/config/env.ts`, `src/backend/postgres.ts`, `src/backend/sqlite.ts`)
