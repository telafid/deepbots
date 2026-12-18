import { useRef, useSyncExternalStore } from "react";
import { ApiError, api, setUnauthorizedHandler, tokenStore } from "../api/client.ts";
import { connectEvents, type SseStatus } from "../api/sse.ts";
import { loginHost } from "../lib/connections.ts";
import { feedLagState, LAG_ALERT_MS, type FeedLagState } from "../lib/feedLag.ts";
import {
  ARCHITECT_ID, type Agent, type AgentDetail, type Approval, type AuditEntry, type Automation, type McpServerView, type MemoryDoc, type Run, type Skill,
} from "../lib/types.ts";

/** Main area: the chat of the selected agent, or one of the cross-agent views of the rail. */
export type View = "chat" | "approvals" | "skills" | "automations" | "connections" | "activity" | "policy";
export type DrawerTab = "overview" | "memory" | "skills" | "automations";

const SEEN_KEY = "deepbots.seen";
const readSeen = (): Record<string, string> => {
  try {
    return JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
};

/**
 * An OAuth login in progress, per server. `start` asks the API for the authorization URL
 * (`starting`), then the operator sees the host (`ready`) and opens the tab with a second click
 * (`waiting`) until an `mcp_oauth` row closes the login.
 */
export type Connect =
  | { phase: "starting" }
  | { phase: "ready"; url: string; host: string }
  | { phase: "waiting" };

export type PendingSend = { message: string; sentAt: string; runId?: string; error?: string };

/** What the rail shows per agent, kept live from SSE even when its chat is not loaded. */
export type Live = { tool?: string; toolCount: number; lastTs?: string };

export type State = {
  auth: "needed" | "checking" | "ok";
  boot: "idle" | "loading" | "ready" | "error";
  bootError?: string;
  agents: Agent[];
  /** Latest run per agent. */
  runs: Record<string, Run>;
  approvals: Approval[];
  /** Approval ids with a decision in flight. */
  deciding: Record<string, "approve" | "reject">;
  approvalErrors: Record<string, string>;
  jaegerUrl: string;
  /** Newest first, capped. */
  feed: AuditEntry[];
  /** Audit rows per loaded agent, ascending by seq. */
  entries: Record<string, AuditEntry[]>;
  history: Record<string, "loading" | "ready" | "error">;
  pending: Record<string, PendingSend>;
  live: Record<string, Live>;
  details: Record<string, AgentDetail | "error">;
  automations: Automation[] | null;
  selected: string;
  view: View;
  drawer: boolean;
  drawerTab: DrawerTab;
  /** All skills (any status), newest first. Null until loaded. */
  skills: Skill[] | null;
  skillDeciding: Record<string, "approve" | "reject">;
  skillErrors: Record<string, string>;
  /** Every MCP server with its login state. Null until loaded. */
  mcpServers: McpServerView[] | null;
  connect: Record<string, Connect>;
  connectErrors: Record<string, string>;
  memory: Record<string, MemoryDoc | "loading" | "error" | "off">;
  /** Per agent: the newest activity the operator has seen (ISO). Kept in localStorage. */
  seen: Record<string, string>;
  sse: SseStatus;
  /** After a quiet feed: its horizon is held back over 30 s (`late`), or the API cannot tell (`unknown`). */
  feedLag: FeedLagState;
  /** Text to put in the composer of an agent (a suggestion click). `n` makes each request new. */
  seed?: { id: string; text: string; n: number };
  /** Bot preselected in the policy simulator. */
  simulateBot?: string;
};

const FEED_CAP = 300;

let state: State = {
  auth: tokenStore.get() ? "ok" : "needed",
  boot: "idle",
  agents: [],
  runs: {},
  approvals: [],
  deciding: {},
  approvalErrors: {},
  jaegerUrl: "http://localhost:16686",
  feed: [],
  entries: {},
  history: {},
  pending: {},
  live: {},
  details: {},
  automations: null,
  selected: ARCHITECT_ID,
  view: "chat",
  drawer: false,
  drawerTab: "overview",
  skills: null,
  skillDeciding: {},
  skillErrors: {},
  mcpServers: null,
  connect: {},
  connectErrors: {},
  memory: {},
  seen: readSeen(),
  sse: "connecting",
  feedLag: "ok",
};

const listeners = new Set<() => void>();
const set = (fn: (s: State) => Partial<State>) => {
  state = { ...state, ...fn(state) };
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

const shallowSame = (a: unknown, b: unknown): boolean =>
  Object.is(a, b) ||
  (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i])));

/**
 * Subscribes to a slice of the store. A selector may build a new array (`filter`, `map`): the last
 * result is kept while its items are the same, so React never sees a fresh value on every read.
 */
export function useStore<T>(selector: (s: State) => T): T {
  const last = useRef<{ v: T } | null>(null);
  return useSyncExternalStore(subscribe, () => {
    const v = selector(state);
    if (last.current && shallowSame(last.current.v, v)) return last.current.v;
    last.current = { v };
    return v;
  });
}
export const getState = () => state;

// ---- event reduction ----

function mergeEntries(list: AuditEntry[] | undefined, add: AuditEntry[]): AuditEntry[] {
  const bySeq = new Map<number, AuditEntry>();
  for (const e of list ?? []) bySeq.set(e.seq, e);
  for (const e of add) bySeq.set(e.seq, e);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

function applyRun(runs: Record<string, Run>, e: AuditEntry): Record<string, Run> {
  if (!e.botId || !e.runId) return runs;
  const cur = runs[e.botId];
  if (e.kind === "run_start") {
    if (cur && cur.id === e.runId) return { ...runs, [e.botId]: { ...cur, status: "running", finishedAt: null, error: null } };
    return {
      ...runs,
      [e.botId]: {
        id: e.runId, botId: e.botId, threadId: "", initiator: e.initiator, status: "running",
        startedAt: e.ts, finishedAt: null, error: null,
      },
    };
  }
  if (e.kind === "run_end" && cur?.id === e.runId) {
    const status = (["ok", "error", "waiting_approval", "expired", "denied"].includes(e.decision ?? "")
      ? e.decision : "error") as Run["status"];
    return {
      ...runs,
      [e.botId]: {
        ...cur, status,
        finishedAt: status === "waiting_approval" ? null : e.ts,
        error: status === "error" ? (e.reason ?? null) : null,
      },
    };
  }
  return runs;
}

function applyLive(live: Record<string, Live>, e: AuditEntry): Record<string, Live> {
  if (!e.botId) return live;
  const cur = live[e.botId] ?? { toolCount: 0 };
  let next: Live = { ...cur, lastTs: e.ts };
  if (e.kind === "run_start") next = { toolCount: 0, lastTs: e.ts };
  else if (e.kind === "tool_call") next = { ...next, tool: e.tool, toolCount: cur.toolCount + 1 };
  else if (e.kind === "tool_result" || e.kind === "tool_denied") next = { ...next, tool: undefined };
  else if (e.kind === "run_end") next = { ...next, tool: undefined };
  return { ...live, [e.botId]: next };
}

let approvalsTimer: ReturnType<typeof setTimeout> | undefined;
function refreshApprovalsSoon() {
  clearTimeout(approvalsTimer);
  approvalsTimer = setTimeout(() => {
    api.approvals().then((approvals) => set(() => ({ approvals }))).catch(() => {});
  }, 250);
}

function onEntry(e: AuditEntry) {
  lastEventAt = Date.now();
  // A row already seen (the /api/audit snapshot and the stream from its head can overlap) changes
  // nothing: applying it again would count its tool call twice.
  if (state.feed.some((f) => f.seq === e.seq)) return;
  set((s) => {
    const patch: Partial<State> = {
      feed: [e, ...s.feed].slice(0, FEED_CAP),
      runs: applyRun(s.runs, e),
      live: applyLive(s.live, e),
    };
    if (e.botId && s.entries[e.botId]) patch.entries = { ...s.entries, [e.botId]: mergeEntries(s.entries[e.botId], [e]) };
    // A finished approval leaves the pending list at once; the refetch below confirms it.
    if (e.kind === "approval" && e.decision && e.decision !== "requested") {
      patch.approvals = s.approvals.filter((a) => a.runId !== e.runId);
    }
    // Drop the optimistic message once the run's own rows arrive.
    if (e.botId && e.kind === "run_start" && s.pending[e.botId]?.runId === e.runId) {
      const { [e.botId]: _, ...rest } = s.pending;
      patch.pending = rest;
    }
    return patch;
  });
  if (e.kind === "approval") refreshApprovalsSoon();
  if (e.kind === "skill_proposed" || e.kind === "skill_decided") refreshSoon("skills", loadSkills);
  if (e.kind === "mcp_oauth" && e.tool && e.decision && e.decision !== "started" && e.decision !== "exchange") {
    // A login that ended (well or not) frees its card, only once the list shows the new status:
    // clearing first would flash "Conectar" back for a moment.
    const id = e.tool;
    const connected = e.decision === "connected";
    void loadMcpServers().then(() => clearConnect(id, connected));
  } else if (e.kind === "mcp_oauth" || (e.kind === "tool_result" && e.tool === "connect_mcp_server")) {
    refreshSoon("mcpServers", loadMcpServers);
  }
  if (e.kind.startsWith("automation_") || e.kind === "event_received") refreshSoon("automations", loadAutomations);
  if (e.kind === "memory_append" && e.botId && state.memory[e.botId]) refreshSoon(`memory:${e.botId}`, () => loadMemory(e.botId!));
  if (e.kind === "grant" || e.kind === "revoke") {
    if (e.botId && state.details[e.botId]) refreshSoon(`details:${e.botId}`, () => loadDetails(e.botId!));
  }
  // The open chat counts as seen.
  if (e.botId && e.botId === state.selected && state.view === "chat") markSeen(e.botId, e.ts);
}

const timers: Record<string, ReturnType<typeof setTimeout>> = {};
function refreshSoon(key: string, fn: () => unknown) {
  clearTimeout(timers[key]);
  timers[key] = setTimeout(() => void fn(), 300);
}

// ---- lifecycle ----

let stopEvents: (() => void) | null = null;

/** When the feed last delivered a row; the lag check runs only after a quiet stretch. */
let lastEventAt = Date.now();
let lagTimer: ReturnType<typeof setInterval> | undefined;

/** Every 30 s: a feed that has not moved asks the API how long its horizon has been held. */
function watchLag() {
  clearInterval(lagTimer);
  lastEventAt = Date.now();
  lagTimer = setInterval(() => {
    if (Date.now() - lastEventAt < LAG_ALERT_MS) {
      if (state.feedLag !== "ok") set(() => ({ feedLag: "ok" }));
      return;
    }
    void api.eventsLag().then(
      (res) => {
        const feedLag = feedLagState(res);
        if (feedLag !== state.feedLag) set(() => ({ feedLag }));
      },
      () => { /* older API or offline: the SSE status already says it */ },
    );
  }, LAG_ALERT_MS);
}

function logout() {
  stopEvents?.();
  stopEvents = null;
  clearInterval(lagTimer);
  tokenStore.clear();
  set(() => ({ auth: "needed", boot: "idle", entries: {}, history: {}, feed: [], pending: {} }));
}
setUnauthorizedHandler(logout);

async function loadAgents(): Promise<Agent[]> {
  try {
    return await api.agents();
  } catch (err) {
    // Older API without /api/agents: bots only, so add the architect ourselves.
    if (err instanceof ApiError && err.status === 404) {
      const list = await api.bots().catch(() => [] as Agent[]);
      return [{ id: ARCHITECT_ID, name: "Arquiteto", purpose: "Cria e ajusta os bots." }, ...list];
    }
    throw err;
  }
}

export async function boot() {
  if (state.boot === "loading" || state.boot === "ready") return;
  set(() => ({ boot: "loading", bootError: undefined }));
  try {
    // The head of the snapshot seeds the SSE cursor, so no event falls between the two. A row
    // in both arrives twice; the merge by seq drops the copy.
    const page = await api.auditAll(100).catch(() => ({ entries: [] as AuditEntry[], head: undefined }));
    const feed = page.entries;
    stopEvents?.();
    stopEvents = connectEvents({
      onEntry,
      onStatus: (sse) => set(() => ({ sse })),
      onUnauthorized: logout,
      resync: async () => (await api.auditAll(1)).head,
    }, page.head);
    watchLag();

    const [agents, runs, approvals, cfg] = await Promise.all([
      loadAgents(),
      api.runs(200).catch(() => [] as Run[]),
      api.approvals().catch(() => [] as Approval[]),
      api.uiConfig().catch(() => null),
    ]);
    const latest: Record<string, Run> = {};
    for (const r of runs) if (!latest[r.botId] || r.startedAt > latest[r.botId]!.startedAt) latest[r.botId] = r;
    const seeded = mergeEntries(undefined, feed).reduce(applyLive, {} as Record<string, Live>);
    set((s) => ({
      boot: "ready",
      live: { ...seeded, ...s.live },
      agents,
      runs: { ...latest, ...s.runs },
      approvals,
      feed: mergeEntries(s.feed, feed).reverse().slice(0, FEED_CAP),
      jaegerUrl: cfg?.jaegerUrl || s.jaegerUrl,
      selected: agents.some((a) => a.id === s.selected) ? s.selected : (agents[0]?.id ?? s.selected),
    }));
    void loadHistory(getState().selected);
    void loadSkills();
    void loadAutomations();
    void loadMcpServers();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return;
    set(() => ({ boot: "error", bootError: (err as Error).message || "Falha ao carregar." }));
  }
}

export async function signIn(token: string): Promise<string | null> {
  set(() => ({ auth: "checking" }));
  try {
    const ok = await api.check(token);
    if (!ok) {
      set(() => ({ auth: "needed" }));
      return "Token recusado pela API.";
    }
    tokenStore.set(token);
    set(() => ({ auth: "ok" }));
    void boot();
    return null;
  } catch {
    set(() => ({ auth: "needed" }));
    return "Não consegui falar com a API. Ela está rodando?";
  }
}

export { logout };

export async function loadHistory(botId: string, force = false) {
  if (!force && (state.history[botId] === "loading" || state.history[botId] === "ready")) return;
  set((s) => ({
    history: { ...s.history, [botId]: "loading" },
    entries: { ...s.entries, [botId]: s.entries[botId] ?? [] },
  }));
  try {
    const rows = (await api.audit(botId, 500)).entries;
    set((s) => ({
      history: { ...s.history, [botId]: "ready" },
      entries: { ...s.entries, [botId]: mergeEntries(s.entries[botId], rows) },
    }));
  } catch {
    set((s) => ({ history: { ...s.history, [botId]: "error" } }));
  }
}

export function selectAgent(id: string) {
  set(() => ({ selected: id, view: "chat" }));
  void loadHistory(id);
  markSeen(id);
  if (state.drawer) openDrawerData(id, state.drawerTab);
}

export function setView(view: View) {
  set(() => ({ view }));
  if (view === "skills") void loadSkills();
  if (view === "automations") void loadAutomations();
  if (view === "connections") void loadMcpServers();
}

export function setDrawer(open: boolean, tab?: DrawerTab) {
  set((s) => ({ drawer: open, drawerTab: tab ?? s.drawerTab }));
  if (open) openDrawerData(state.selected, tab ?? state.drawerTab);
}

function openDrawerData(id: string, tab: DrawerTab) {
  if (id === ARCHITECT_ID) return;
  void loadDetails(id);
  if (tab === "memory") void loadMemory(id);
  if (tab === "skills") void loadSkills();
  if (tab === "automations") void loadAutomations();
}

/** Marks the agent's activity up to `ts` (default: now) as seen. */
export function markSeen(id: string, ts = new Date().toISOString()) {
  if ((state.seen[id] ?? "") >= ts) return;
  set((s) => ({ seen: { ...s.seen, [id]: ts } }));
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(state.seen));
  } catch {
    // storage full or blocked: unread marks only live for this tab
  }
}

export async function loadDetails(id: string) {
  const detail = await api.agent(id).catch(() => "error" as const);
  set((s) => ({ details: { ...s.details, [id]: detail } }));
}

export async function loadAutomations() {
  const automations = await api.automations().catch(() => null);
  if (automations) set(() => ({ automations }));
}

export async function loadSkills() {
  const skills = await api.skills().catch(() => null);
  if (skills) set(() => ({ skills: [...skills].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) }));
}

export async function loadMcpServers() {
  const mcpServers = await api.mcpServers().catch(() => null);
  if (mcpServers) set(() => ({ mcpServers }));
}

/** Drops the login in progress of a server, and its last error too once it is connected. */
function clearConnect(id: string, clearError = false) {
  if (!state.connect[id] && !(clearError && state.connectErrors[id])) return;
  set((s) => {
    const { [id]: _, ...connect } = s.connect;
    if (!clearError) return { connect };
    const { [id]: __, ...connectErrors } = s.connectErrors;
    return { connect, connectErrors };
  });
}

/**
 * First click of a login: asks the API for the authorization URL. The tab does not open here:
 * the operator reads the host first, then `openLogin` opens it on a second, direct click.
 */
export async function startConnect(id: string): Promise<void> {
  set((s) => {
    const { [id]: _, ...errs } = s.connectErrors;
    return { connect: { ...s.connect, [id]: { phase: "starting" } }, connectErrors: errs };
  });
  try {
    const { authorizationUrl } = await api.startOAuth(id);
    const host = loginHost(authorizationUrl);
    if (!host) throw new Error("A API devolveu uma URL de login inválida.");
    set((s) => ({ connect: { ...s.connect, [id]: { phase: "ready", url: authorizationUrl, host } } }));
  } catch (err) {
    clearConnect(id);
    if (err instanceof ApiError && err.status === 401) return;
    set((s) => ({ connectErrors: { ...s.connectErrors, [id]: (err as Error).message || "Falha ao iniciar o login." } }));
    void loadMcpServers();
  }
}

/** Second click: opens the login in a new tab, then waits for the `mcp_oauth` row that ends it. */
export function openLogin(id: string) {
  const c = state.connect[id];
  if (c?.phase !== "ready") return;
  window.open(c.url, "_blank", "noopener");
  set((s) => ({ connect: { ...s.connect, [id]: { phase: "waiting" } } }));
}

export async function loadMemory(id: string) {
  if (!state.memory[id]) set((s) => ({ memory: { ...s.memory, [id]: "loading" } }));
  try {
    const doc = await api.memory(id);
    set((s) => ({ memory: { ...s.memory, [id]: doc } }));
  } catch (err) {
    // 404 "memory is not configured": the server runs without a data dir.
    const off = err instanceof ApiError && err.status === 404;
    set((s) => ({ memory: { ...s.memory, [id]: off ? "off" : "error" } }));
  }
}

/** Activates or rejects a skill a bot proposed. Only the operator can do this. */
export function decideSkill(id: string, decision: "approve" | "reject") {
  set((s) => {
    const { [id]: _, ...errs } = s.skillErrors;
    return { skillDeciding: { ...s.skillDeciding, [id]: decision }, skillErrors: errs };
  });
  api.decideSkill(id, decision).then(
    (skill) => set((s) => {
      const { [id]: _, ...deciding } = s.skillDeciding;
      return { skillDeciding: deciding, skills: (s.skills ?? []).map((k) => (k.id === id ? skill : k)) };
    }),
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) return;
      set((s) => {
        const { [id]: _, ...deciding } = s.skillDeciding;
        return { skillDeciding: deciding, skillErrors: { ...s.skillErrors, [id]: (err as Error).message || "Falha ao decidir." } };
      });
      void loadSkills();
    },
  );
}

export async function send(agentId: string, message: string) {
  const sentAt = new Date().toISOString();
  set((s) => ({ pending: { ...s.pending, [agentId]: { message, sentAt } } }));
  try {
    const { runId } = await api.send(agentId, agentId === ARCHITECT_ID, message);
    set((s) => {
      const p = s.pending[agentId];
      if (!p) return {};
      // The run_start may already be here (SSE beat the 202): then the optimistic row goes.
      const seen = s.entries[agentId]?.some((e) => e.runId === runId && e.kind === "run_start");
      if (seen) {
        const { [agentId]: _, ...rest } = s.pending;
        return { pending: rest };
      }
      return { pending: { ...s.pending, [agentId]: { ...p, runId } } };
    });
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return;
    set((s) => ({
      pending: { ...s.pending, [agentId]: { message, sentAt, error: (err as Error).message || "Falha ao enviar." } },
    }));
  }
}

export function dismissPending(agentId: string) {
  set((s) => {
    const { [agentId]: _, ...rest } = s.pending;
    return { pending: rest };
  });
}

/** Fire and forget: approving resumes the run and can take minutes; SSE reports the outcome. */
export function decide(approvalId: string, decision: "approve" | "reject") {
  set((s) => {
    const { [approvalId]: _, ...errs } = s.approvalErrors;
    return { deciding: { ...s.deciding, [approvalId]: decision }, approvalErrors: errs };
  });
  const done = (error?: string) =>
    set((s) => {
      const { [approvalId]: _, ...deciding } = s.deciding;
      return {
        deciding,
        approvalErrors: error ? { ...s.approvalErrors, [approvalId]: error } : s.approvalErrors,
        approvals: error ? s.approvals : s.approvals.filter((a) => a.id !== approvalId),
      };
    });
  api.decide(approvalId, decision).then(
    () => {
      done();
      refreshApprovalsSoon();
    },
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 409) {
        done(); // someone (or the expiry sweep) already decided it
        refreshApprovalsSoon();
      } else if (!(err instanceof ApiError && err.status === 401)) {
        done((err as Error).message || "Falha ao decidir.");
      }
    },
  );
}

export function seedComposer(id: string, text: string) {
  selectAgent(id);
  set((s) => ({ seed: { id, text, n: (s.seed?.n ?? 0) + 1 } }));
}

export function openSimulator(botId?: string) {
  set(() => ({ view: "policy", simulateBot: botId, drawer: false }));
}
