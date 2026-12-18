import type {
  Approval, AuditEntry, Automation, AutomationRun, Bot, McpOAuth, McpOAuthStatus, McpServer, McpTool, NewAutomation, NewBot,
  NewMcpServer, Run, RunStatus, Skill, SkillStatus,
} from "./types.ts";

/** An audit row without the fields the store fills in (`seq` and `ts`). */
export type AuditDraft = Omit<AuditEntry, "seq" | "ts">;

/** Operations whose writes and audit rows must land together or not at all. */
export interface AtomicOps {
  startRun(r: { id: string; botId: string; threadId: string; initiator: string }, audit: AuditDraft): Promise<Run>;
  finishRun(runId: string, status: RunStatus, error: string | null, audit: AuditDraft): Promise<boolean>;
  /**
   * Moves a `running` run to `waiting_approval` with its new pending approval. Resolves undefined,
   * writing nothing, when the run is no longer `running` (swept or finished meanwhile).
   */
  pauseForApproval(
    runId: string,
    a: { botId: string; tool: string; args: unknown },
    audit: { requested: AuditDraft; runEnd: AuditDraft },
  ): Promise<Approval | undefined>;
  /**
   * Decides a pending approval and moves its `waiting_approval` run back to `running`. Rejects with
   * NotPendingError, writing nothing, when the approval is not pending or the run no longer waits.
   */
  decideAndResume(
    approvalId: string,
    decision: "approved" | "rejected",
    by: string,
    audit: { decision: AuditDraft; runStart: AuditDraft },
  ): Promise<void>;
  expireAndFinishRuns(
    cutoffIso: string,
    auditFor: (a: Approval, run: Run | undefined) => AuditDraft[],
  ): Promise<Approval[]>;
  sweepInterrupted(reason: string): Promise<Run[]>;
  /**
   * Moves next_run_at from `expectedNextRunAt` to `nextRunAt` (compare-and-set), then claims the
   * minute. Returns the claim key, or null when the CAS lost or the minute is already held. `audit`
   * rows are stamped at `audit.at` and written only when the CAS wins.
   */
  claimSlot(
    automationId: string,
    scheduledFor: number,
    expectedNextRunAt: number | null,
    nextRunAt: number | null,
    audit?: { rows: AuditDraft[]; at: number },
  ): Promise<string | null>;
  /**
   * Tick-time skip, with no claim: writes `audit` stamped at `at` and moves next_run_at from
   * `expectedNextRunAt` to `nextRunAt` (compare-and-set). `skipped` also records last_status
   * `skipped` at `at`; `disable` disables the automation. Returns false, writing nothing, when the CAS lost.
   */
  advanceSlot(
    automationId: string,
    expectedNextRunAt: number | null,
    nextRunAt: number | null,
    audit: AuditDraft[],
    at: number,
    opts?: { skipped?: boolean; disable?: boolean },
  ): Promise<boolean>;
  /**
   * Writes a skip audit row stamped at `at`. With `claimKey`, also closes that `automation_runs` row
   * as `skipped`, and writes nothing at all when the row is no longer `claimed`.
   */
  skipSlots(automationId: string, audit: AuditDraft, at: number, claimKey?: string): Promise<void>;
  /**
   * Closes a `claimed` automation run as `status` with `runId`, after writing `audit` stamped at
   * `at`. Returns false, writing nothing, when the row is no longer `claimed` (settled meanwhile).
   */
  finishAutomationRun(claimKey: string, status: string, runId: string, audit: AuditDraft, at: number): Promise<boolean>;
  /**
   * Closes an open (`claimed` or `waiting_approval`) automation run. `audit` rows are written first.
   * `status = "waiting_approval"` records the status without touching the failure counter.
   * `maxFailures: null` never disables. `countFailure: false` records the status without touching the
   * counter (an interrupted run). `settled: false` means the row was not open and nothing was written.
   * `automation` is the row after the settle, `undefined` when it was deleted.
   */
  settleAutomationRun(
    key: string,
    status: string,
    runId: string | null,
    result: { automationId: string; ok: boolean; at: number; maxFailures: number | null; countFailure?: boolean },
    audit: AuditDraft[],
  ): Promise<{ settled: boolean; disabled: boolean; automation: Automation | undefined }>;
  receiveEvent(
    automationId: string,
    runId: string,
    at: number,
    replay: { key: string; expiresAt: number },
    audit: AuditDraft,
  ): Promise<{ key: string } | { busy: true } | { replayed: true }>;
  addGrantsAudited(botId: string, caps: string[], by: string, audit: AuditDraft): Promise<void>;
  removeGrantsAudited(botId: string, caps: string[], audit: AuditDraft): Promise<void>;
  addDenyAudited(capability: string, audit: AuditDraft): Promise<void>;
  addSecretScopeAudited(name: string, scope: string, audit: AuditDraft): Promise<void>;
  /** Deletes and returns the row when it exists and `createdAt > now - 600_000`. A stale row is deleted too. */
  consumeOAuthState(state: string, now: number): Promise<{ serverId: string; codeVerifier: string } | undefined>;
  /**
   * Sets tokens, expiresAt, status `connected`, connectedAt, lastError null, bumps `version`, and
   * appends the audit row first. Rejects, writing nothing, when the server has no OAuth row.
   */
  finishOAuthLogin(serverId: string, tokens: string, expiresAt: number | null, audit: AuditDraft): Promise<void>;
  /**
   * Sets status and lastError with the audit row. With `onlyFrom`, writes nothing and returns false
   * unless the status is `onlyFrom`. Also false, writing nothing, when the server has no OAuth row.
   */
  markOAuth(
    serverId: string, status: "error" | "expired", lastError: string, audit: AuditDraft, onlyFrom?: McpOAuthStatus,
  ): Promise<boolean>;
}

/**
 * An opaque position in the audit feed. SQLite: the `seq` (`^\d+$`). Postgres: `<tx_id>.<seq>`,
 * where the feed orders by `(tx_id, seq)` and reads only below the snapshot horizon. See
 * "O feed de auditoria" in the storage backends spec.
 */
export type FeedCursor = string;
/** A page of the feed. `head` is where the next read resumes, also when `entries` is empty. */
export type FeedPage = { entries: { cursor: FeedCursor; entry: AuditEntry }[]; head: FeedCursor };

export type FeedLag = { lagMs: number; reason?: undefined } | { lagMs: null; reason: string };

/** Largest value of a Postgres `bigint` (`seq`); `xid8` is unsigned 64-bit. */
const INT8_MAX = 9_223_372_036_854_775_807n;
const XID8_MAX = 18_446_744_073_709_551_615n;

/**
 * Validates a client-supplied cursor for the adapter `kind`. Returns it unchanged, or null when it
 * is malformed or out of range (an old numeric cursor is malformed for Postgres).
 */
export function parseFeedCursor(kind: "sqlite" | "postgres", raw: string): FeedCursor | null {
  if (kind === "sqlite") {
    if (!/^\d+$/.test(raw)) return null;
    return BigInt(raw) <= BigInt(Number.MAX_SAFE_INTEGER) ? raw : null;
  }
  const m = /^(\d+)\.(\d+)$/.exec(raw);
  if (!m) return null;
  return BigInt(m[1]!) <= XID8_MAX && BigInt(m[2]!) <= INT8_MAX ? raw : null;
}

export interface BotsRepo {
  create(b: NewBot): Promise<Bot>;
  get(id: string): Promise<Bot | undefined>;
  list(): Promise<Bot[]>;
  setSubagents(id: string, subagents: unknown[]): Promise<void>;
  delete(id: string): Promise<void>;
}

export interface GrantsRepo {
  /** Sorted by capability. */
  list(botId: string): Promise<string[]>;
  /** Adds every capability in one transaction; an existing grant is kept. */
  add(botId: string, caps: string[], by: string): Promise<void>;
  /** Removes every capability in one transaction. */
  remove(botId: string, caps: string[]): Promise<void>;
}

export interface GlobalPolicyRepo {
  /** The globally denied capabilities, sorted. */
  denies(): Promise<string[]>;
  add(capability: string): Promise<void>;
  remove(capability: string): Promise<void>;
}

export interface SecretScopesRepo {
  add(secretName: string, scope: string): Promise<void>;
  allowed(secretName: string, scope: string): Promise<boolean>;
  /** Every secret name that has at least one scope. */
  names(): Promise<string[]>;
  /** Every `(secret, scope)` pair whose scope starts with `prefix`, ordered by secret name then scope. */
  listByPrefix(prefix: string): Promise<{ name: string; scope: string }[]>;
  /** Names of the secrets allowed for `scope`, in a stable (alphabetical) order. */
  listByScope(scope: string): Promise<string[]>;
}

export interface AuditRepo {
  /** Appends one row and returns its `seq`. */
  append(e: AuditEntry): Promise<number>;
  /** Newest first. */
  list(filter?: { botId?: string; limit?: number }): Promise<AuditEntry[]>;
  /** Args of the first `run_start` row of a run (the runner stores the run's inputs there). */
  runStartArgs(runId: string): Promise<unknown>;
  /** An opaque position in the audit log; rows written later are "since" it. */
  runMark(): Promise<string>;
  /** Number of `tool_call` rows of `runId` written after `mark`. */
  toolCallsSince(runId: string, mark: string): Promise<number>;
  /** Rows after `after`, in feed order, never skipping a row that commits later. */
  feed(after: FeedCursor, limit: number): Promise<FeedPage>;
  /** Where a new reader starts: every row written from now on is after it. */
  feedHead(): Promise<FeedCursor>;
  /** Newest rows first, plus the feed head read with them, for a reader that then follows the feed. */
  recent(filter?: { botId?: string; limit?: number }): Promise<{ entries: AuditEntry[]; head: FeedCursor }>;
  /**
   * How long the feed horizon has been held back, in ms (0 when nothing holds it), or null with
   * a reason when this connection cannot see every writer.
   */
  feedLag(): Promise<FeedLag>;
}

export interface RunsRepo {
  start(r: { botId: string; threadId: string; initiator: string; id?: string }): Promise<Run>;
  get(id: string): Promise<Run | undefined>;
  setStatus(id: string, status: RunStatus): Promise<void>;
  finish(id: string, status: RunStatus, error?: string): Promise<void>;
  /** Runs on `threadId` that wait for a human decision. */
  waitingOnThread(threadId: string): Promise<Run[]>;
  listByStatus(status: RunStatus): Promise<Run[]>;
  /** Newest first, optionally for one bot. */
  list(filter?: { botId?: string; limit?: number }): Promise<Run[]>;
  listByBot(botId: string, limit?: number): Promise<Run[]>;
}

export interface ApprovalsRepo {
  create(a: { runId: string; botId: string; tool: string; args: unknown }): Promise<Approval>;
  get(id: string): Promise<Approval | undefined>;
  /** Only a pending approval can be decided; returns false otherwise. */
  decide(id: string, decision: "approved" | "rejected", by: string): Promise<boolean>;
  /** True when `runId` has at least one approval still pending. */
  hasPending(runId: string): Promise<boolean>;
  listPending(botId?: string): Promise<Approval[]>;
  /** Expire pending approvals older than `ms`; returns the expired rows. */
  expireOlderThan(ms: number): Promise<Approval[]>;
}

export interface AutomationsRepo {
  create(a: NewAutomation): Promise<Automation>;
  get(id: string): Promise<Automation | undefined>;
  list(botId?: string): Promise<Automation[]>;
  listEnabled(): Promise<Automation[]>;
  setEnabled(id: string, enabled: boolean): Promise<void>;
  setNextRun(id: string, nextRunAt: number | null): Promise<void>;
  /** Record an outcome; failures accumulate, success resets the counter. `at` defaults to now. */
  recordResult(id: string, status: string, ok: boolean, at?: number): Promise<void>;
  /** Record a status without touching the failure counter. `at` defaults to now. */
  recordStatus(id: string, status: string, at?: number): Promise<void>;
  delete(id: string): Promise<void>;
}

export interface AutomationRunsRepo {
  /** Claim the minute slot; false when another claimant already holds it. */
  claim(automationId: string, scheduledFor: number): Promise<boolean>;
  /** Automation runs in `status`, oldest slot first. */
  listByStatus(status: string): Promise<AutomationRun[]>;
  /** The automation run that started bot run `runId`, if any. */
  byRunId(runId: string): Promise<AutomationRun | undefined>;
  list(automationId: string, limit?: number): Promise<AutomationRun[]>;
}

export interface McpServersRepo {
  create(s: NewMcpServer): Promise<McpServer>;
  get(id: string): Promise<McpServer | undefined>;
  list(scope?: string): Promise<McpServer[]>;
  /** Deletes the server, its tools, its OAuth row and its pending logins in one transaction. */
  delete(id: string): Promise<void>;
}

export interface McpOAuthRepo {
  get(serverId: string): Promise<McpOAuth | undefined>;
  list(): Promise<McpOAuth[]>;
  saveClient(serverId: string, clientInfo: string, redirectUri: string): Promise<void>;
  saveDiscovery(serverId: string, discovery: string): Promise<void>;
  /** Writes only while `version` is `expectedVersion`, then bumps it. False when it lost the race. */
  saveTokens(serverId: string, tokens: string, expiresAt: number | null, expectedVersion: number): Promise<boolean>;
  /**
   * Keeps `state` as the server's only pending login: the server's older states are dropped with
   * the insert, so a leftover tab of an older start is an unknown state and can change nothing.
   */
  putPending(p: { state: string; serverId: string; codeVerifier: string; createdAt: number }): Promise<void>;
}

export interface McpToolsRepo {
  upsert(t: McpTool): Promise<void>;
  get(serverId: string, name: string): Promise<McpTool | undefined>;
  list(serverId: string): Promise<McpTool[]>;
  delete(serverId: string, name: string): Promise<void>;
}

export interface McpTokensRepo {
  issue(botId: string): Promise<string>;
  revoke(token: string): Promise<void>;
  botFor(token: string): Promise<string | undefined>;
}

export interface SkillsRepo {
  /**
   * Stores a `pending` skill. The `skill_proposed` audit row is written first, in the same
   * transaction. Refuses a name already pending or active for the bot, and more than `maxPending`.
   */
  propose(
    s: { botId: string; name: string; description: string; body: string; runId: string | null; initiator: AuditEntry["initiator"] },
    maxPending: number,
  ): Promise<Skill>;
  get(id: string): Promise<Skill | undefined>;
  /** Oldest first, optionally filtered by status and bot. */
  list(filter?: { status?: SkillStatus; botId?: string }): Promise<Skill[]>;
  /** The active skill `name` of `botId`, if any. */
  active(botId: string, name: string): Promise<Skill | undefined>;
  /**
   * Human decision on a pending skill. Only the operator API calls this. The `skill_decided`
   * audit row is written first, in the same transaction. A skill that is no longer pending, or an
   * approval that would clash with an active name, throws `SkillConflictError` and writes nothing.
   */
  decide(id: string, decision: "approve" | "reject", by: string): Promise<Skill>;
}

/** The async store port: one repository per aggregate, plus the atomic operations. */
export interface Store {
  /** The adapter, which decides the feed cursor format (`parseFeedCursor`). */
  readonly kind: "sqlite" | "postgres";
  bots: BotsRepo;
  grants: GrantsRepo;
  globalPolicy: GlobalPolicyRepo;
  secretScopes: SecretScopesRepo;
  audit: AuditRepo;
  runs: RunsRepo;
  approvals: ApprovalsRepo;
  automations: AutomationsRepo;
  automationRuns: AutomationRunsRepo;
  mcpServers: McpServersRepo;
  mcpTools: McpToolsRepo;
  mcpOAuth: McpOAuthRepo;
  mcpTokens: McpTokensRepo;
  skills: SkillsRepo;
  atomic: AtomicOps;
  close(): Promise<void>;
}
