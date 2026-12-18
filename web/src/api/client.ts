import type {
  Agent, AgentDetail, Approval, AuditEntry, Automation, McpServerView, MemoryDoc, OAuthStart, Run, Simulation, SimulationRequest, Skill, SkillStatus,
} from "../lib/types.ts";

const TOKEN_KEY = "deepbots.token";

export type AuditPage = { entries: AuditEntry[]; head: string };

export const tokenStore = {
  get: (): string | null => localStorage.getItem(TOKEN_KEY),
  set: (t: string) => localStorage.setItem(TOKEN_KEY, t),
  clear: () => localStorage.removeItem(TOKEN_KEY),
};

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Called on any 401: the store drops the token and shows the token screen. */
let onUnauthorized: () => void = () => {};
export const setUnauthorizedHandler = (fn: () => void) => {
  onUnauthorized = fn;
};

export function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${tokenStore.get() ?? ""}`, ...extra };
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: authHeaders(init.body ? { "Content-Type": "application/json" } : {}),
  });
  if (res.status === 401) {
    onUnauthorized();
    throw new ApiError(401, "Token recusado.");
  }
  const text = await res.text();
  let data: unknown = undefined;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = (data as { error?: string } | undefined)?.error ?? `HTTP ${res.status}`;
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

const post = <T>(path: string, body: unknown) => request<T>(path, { method: "POST", body: JSON.stringify(body) });

export const api = {
  /** Validates a token without touching the stored one. */
  async check(token: string): Promise<boolean> {
    const res = await fetch("/api/config/ui", { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401) return false;
    if (!res.ok && res.status !== 404) throw new ApiError(res.status, `HTTP ${res.status}`);
    return true;
  },
  agents: () => request<Agent[]>("/api/agents"),
  bots: () => request<Agent[]>("/api/bots"),
  /** Newest rows first, plus `head`: the feed cursor to start /api/events from. */
  auditAll: (limit = 100) => request<AuditPage>(`/api/audit?limit=${limit}`),
  agent: (id: string) => request<AgentDetail>(`/api/bots/${encodeURIComponent(id)}`),
  runs: (limit = 200) => request<Run[]>(`/api/runs?limit=${limit}`),
  approvals: () => request<Approval[]>("/api/approvals"),
  automations: () => request<Automation[]>("/api/automations"),
  uiConfig: () => request<{ jaegerUrl: string }>("/api/config/ui"),
  audit: (botId: string, limit = 500) =>
    request<AuditPage>(`/api/audit?botId=${encodeURIComponent(botId)}&limit=${limit}`),
  /**
   * How long the live feed has been held back by an open transaction (always 0 with SQLite), or
   * null with a reason when the API cannot see every writer.
   */
  eventsLag: () => request<{ lagMs: number | null; reason?: string }>("/api/events/lag"),
  send: (agentId: string, isArchitect: boolean, message: string) =>
    post<{ runId: string; status: string }>(
      isArchitect ? "/api/architect/chat" : `/api/bots/${encodeURIComponent(agentId)}/run`,
      { message, async: true },
    ),
  memory: (botId: string) => request<MemoryDoc>(`/api/bots/${encodeURIComponent(botId)}/memory`),
  skills: (status?: SkillStatus) => request<Skill[]>(`/api/skills${status ? `?status=${status}` : ""}`),
  decideSkill: (id: string, decision: "approve" | "reject") =>
    post<Skill>(`/api/skills/${encodeURIComponent(id)}`, { decision }),
  simulate: (req: SimulationRequest) => post<Simulation>("/api/policy/simulate", req),
  mcpServers: () => request<McpServerView[]>("/api/mcp-servers"),
  /** Starts the OAuth login of a server; the operator opens the returned URL with a second click. */
  startOAuth: (id: string) => post<OAuthStart>(`/api/mcp-servers/${encodeURIComponent(id)}/oauth/start`, {}),
  decide: (approvalId: string, decision: "approve" | "reject") =>
    post<unknown>(`/api/approvals/${encodeURIComponent(approvalId)}`, { decision }),
};
