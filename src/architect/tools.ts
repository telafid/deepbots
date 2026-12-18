import { randomBytes } from "node:crypto";
import { assertWebhookUrl, type WebhookOpts } from "../scheduler/webhook.ts";
import { tool, type StructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { SECRET_HEADER, SECRET_REF } from "../config/env.ts";
import { coveredBy, parseSubagents } from "../bots/factory.ts";
import type { Initiator, RunInput, RunOutcome } from "../bots/runner.ts";
import type { ListedMcpTool } from "../mcp/client.ts";
import { MAX_SCRIPT_TIMEOUT_SEC } from "../mcp/hosted.ts";
import { BUILTIN_TOOL_NAMES, parseCapability, type Capability } from "../policy/capabilities.ts";
import type { AuditDraft, Store } from "../store/port.ts";
import { MCP_SERVER_ID, type AuditEntry } from "../store/types.ts";
import { ensureWorkspace } from "../workspace/workspace.ts";
import { nextRunAt, validateSchedule, type Schedule } from "../scheduler/schedule.ts";

export const ARCHITECT_ID = "architect";

/** Architect tools that wait for a human decision when approval is required. */
export const APPROVAL_GATED = [
  "grant", "set_subagents", "create_mcp_server", "add_mcp_tool", "connect_mcp_server", "create_automation",
] as const;

export type ArchitectToolDeps = {
  store: Store;
  dataDir: string;
  runner: { run(botId: string, input: RunInput): Promise<RunOutcome> };
  /** The architect run that issues the calls, for audit rows. */
  runId: string;
  initiator: Initiator;
  /** When true, `revoke` refuses `approval:` entries (dropping a gate widens access). */
  requireApproval?: boolean;
  /** Lets `connect_mcp_server` accept `http://127.0.0.1` (tests only). */
  allowLocalHttpMcp?: boolean;
  /** True when DEEPBOTS_OAUTH_KEY is set; `connect_mcp_server` with `auth: "oauth"` needs it. */
  oauthEnabled: boolean;
  /** Suffix of new bot ids. Default: 4 random hex chars. */
  idSuffix?: () => string;
  now?: () => number;
  /** Webhook url checks (injectable resolver for tests). */
  webhook?: WebhookOpts;
  /** Reloads the masking cache; called after a write that adds an MCP server commits. */
  refreshSecrets: () => Promise<void>;
  /** Lists an external server's tools over its own auth. Absent: `list_mcp_server_tools` refuses. */
  listExternalTools?: (serverId: string, botId: string) => Promise<ListedMcpTool[]>;
};

const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** Above this many tools, an unfiltered `list_mcp_server_tools` returns names only. */
const MAX_DESCRIBED = 40;
const HOST = /^[a-z0-9.-]+$/;

/** Lowercase ascii slug of at most `max` chars. */
export function slugify(name: string, max: number): string {
  return name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, max).replace(/-+$/, "");
}

const GRAMMAR = [
  "fs.read: ls, read_file, glob, grep in the bot workspace (sandbox)",
  "fs.write: write_file, edit_file (needs fs.read)",
  "shell: execute commands in the bot sandbox (no network)",
  "todo: write_todos",
  "subagents: task tool for the subagents set with set_subagents",
  "host.git:<url pattern>: git_clone and git_pull on the host for matching https urls (* matches any text)",
  "mcp:<serverId>/<tool>: one MCP tool. mcp:<serverId>/* expands to a hosted server's current tools; on an external server it grants nothing, so grant external tools by name (list_mcp_server_tools shows the names)",
  "approval:<tool>: the bot needs human approval before each call of <tool>. <tool> is the name the bot sees: a built-in tool (ls, read_file, glob, grep, write_file, edit_file, execute, write_todos, task), git_clone or git_pull, or <serverId>_<tool> for an MCP tool (for mcp:weather/forecast write approval:weather_forecast)",
  "memory: memory_read and memory_append, long-term notes kept on the host across runs and threads (outside the sandbox); the notes enter the system prompt as data. approval:memory_append gates each write",
  "skills: list_skills, load_skill, propose_skill. The bot proposes reusable procedures; only the operator activates them. A skill is text and grants nothing",
];

const SubagentSchema = z.object({
  name: z.string(), description: z.string(), systemPrompt: z.string(), capabilities: z.array(z.string()),
});

const ScheduleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("at"), at: z.string().describe("ISO 8601 date in the future") }),
  z.object({ kind: z.literal("every"), everyMs: z.number().int().describe("interval in ms, at least 60000") }),
  z.object({ kind: z.literal("cron"), expr: z.string(), tz: z.string().describe("IANA timezone, e.g. America/Sao_Paulo") }),
  z.object({ kind: z.literal("event"), source: z.string().describe('"webhook"'), secretRef: z.string().optional().describe("secret:<NAME> for the HMAC signature, never the secret value") }),
]);

/** Headers that may carry a literal value; every other header value must be a `secret:<NAME>` ref. */
const LITERAL_HEADERS = new Set(["accept", "content-type", "user-agent"]);
const headersOk = (h: Record<string, string>) =>
  Object.entries(h).every(([k, v]) => (LITERAL_HEADERS.has(k.toLowerCase()) && !/secret:/i.test(v)) || SECRET_HEADER.test(v));
const HttpSpec = z.object({
  method: z.enum(["GET", "POST", "PUT", "DELETE"]),
  urlTemplate: z.string().regex(/^https:\/\//, "urlTemplate must start with https://"),
  headers: z.record(z.string(), z.string())
    .refine(headersOk, "header values must be secret:<NAME> (NAME in [A-Z0-9_]), optionally after Bearer, token or Basic (e.g. \"Bearer secret:GITHUB_TOKEN\"); only Accept, Content-Type and User-Agent may be literal")
    .optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  allowedHosts: z.array(z.string().regex(HOST, "allowedHosts entries must be lowercase host names")).min(1, "allowedHosts must not be empty"),
}).strict();
const ScriptSpec = z.object({
  code: z.string().min(1),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  timeoutSec: z.number().int("timeoutSec must be an integer")
    .positive("timeoutSec must be > 0").max(MAX_SCRIPT_TIMEOUT_SEC, `timeoutSec must be <= ${MAX_SCRIPT_TIMEOUT_SEC}`),
}).strict();
const DEFAULT_INPUT_SCHEMA = { type: "object", properties: {} };

const zodMessage = (e: z.ZodError) => e.issues.map((i) => `${i.path.join(".") || "spec"}: ${i.message}`).join("; ");

/**
 * The architect's control-plane tools. Each tool validates everything it is given and throws
 * on a bad request; the architect agent turns a throw into a tool error for the model.
 * Gated tools run only after approval (the HITL interrupt fires before the tool body).
 */
export function architectTools(deps: ArchitectToolDeps): StructuredTool[] {
  const { store } = deps;
  const now = deps.now ?? Date.now;

  /** The audit row of a grant change; the store stamps `ts` and writes it with the change. */
  const draft = (kind: AuditEntry["kind"], botId: string | null, toolName: string, args: unknown): AuditDraft => ({
    botId, runId: deps.runId, actor: "architect", initiator: deps.initiator, kind, tool: toolName, args,
  });

  const requireBot = async (botId: string) => {
    if (botId === ARCHITECT_ID) throw new Error("the architect is not a bot and cannot be changed by its own tools");
    const bot = await store.bots.get(botId);
    if (!bot) throw new Error(`bot ${botId} not found`);
    return bot;
  };

  const parseAll = (caps: string[]): Capability[] => caps.map((c) => { parseCapability(c); return c; });

  /** Store scope from `global` | `bot:<botId>` (the store keeps a bare bot id). */
  const toScope = async (scope: string): Promise<string> => {
    if (scope === "global") return "global";
    const m = /^bot:(.+)$/.exec(scope);
    if (!m) throw new Error(`scope must be "global" or "bot:<botId>", got ${JSON.stringify(scope)}`);
    return (await requireBot(m[1]!)).id;
  };
  const showScope = (scope: string) => (scope === "global" ? "global" : `bot:${scope}`);

  const serverId = async (name: string) => {
    const id = slugify(name, 40);
    if (!MCP_SERVER_ID.test(id)) throw new Error(`cannot derive a server id from name ${JSON.stringify(name)}`);
    if (await store.mcpServers.get(id)) throw new Error(`mcp server ${id} already exists`);
    return id;
  };

  /** Extra checks for mcp grants: the server must exist and be visible to the bot. */
  const checkMcpGrant = async (botId: string, cap: Capability) => {
    const p = parseCapability(cap);
    if (p.kind !== "mcp") return;
    const server = await store.mcpServers.get(p.serverId);
    if (!server) throw new Error(`mcp server ${p.serverId} not found`);
    if (server.scope !== "global" && server.scope !== botId) {
      throw new Error(`mcp server ${p.serverId} is scoped to another bot`);
    }
    if (server.kind === "external" && p.tool === "*") {
      throw new Error(`${cap} grants nothing: external tool lists are not stored, grant each tool by name (mcp:${p.serverId}/<tool>)`);
    }
    if (server.kind === "hosted" && p.tool !== "*" && !(await store.mcpTools.get(p.serverId, p.tool))) {
      throw new Error(`tool ${p.tool} not found on mcp server ${p.serverId}`);
    }
  };

  /**
   * An `approval:<name>` gate matches tools by the name the bot sees. Accept only a built-in tool
   * name, a host git tool, or `<serverId>_<tool>` for a stored hosted tool or an external tool that
   * is granted (in this call or already). Anything else would gate nothing while the tool runs.
   */
  const checkApprovalGrant = async (botId: string, cap: Capability, caps: Capability[]) => {
    const p = parseCapability(cap);
    if (p.kind !== "approval") return;
    if (BUILTIN_TOOL_NAMES.has(p.tool)) return;
    const us = p.tool.indexOf("_");
    const sid = us > 0 ? p.tool.slice(0, us) : "";
    const toolName = us > 0 ? p.tool.slice(us + 1) : "";
    const server = sid && toolName ? await store.mcpServers.get(sid) : undefined;
    const hint = "use the tool name the bot sees: a built-in tool (execute, write_file, ...), git_clone/git_pull, or <serverId>_<tool> for an MCP tool";
    if (!server) throw new Error(`${cap}: ${p.tool} is not a tool name; ${hint}`);
    if (server.kind === "hosted") {
      if (!(await store.mcpTools.get(sid, toolName))) throw new Error(`${cap}: tool ${toolName} not found on mcp server ${sid}; ${hint}`);
      return;
    }
    const mcpCap = `mcp:${sid}/${toolName}`;
    if (!caps.includes(mcpCap) && !(await store.grants.list(botId)).includes(mcpCap)) {
      throw new Error(`${cap}: external tool ${toolName} of ${sid} is not granted; grant ${mcpCap} with it`);
    }
  };

  const json = (v: unknown) => JSON.stringify(v);

  /**
   * How an external server authenticates. For OAuth, `hasAuth` is true only while the login is
   * `connected`, and `status` says what the operator must do otherwise.
   */
  const externalAuth = async (s: { id: string; auth: string; authSecretRef?: string | null }) => {
    if (s.auth !== "oauth") {
      if (!s.authSecretRef) return { auth: s.auth, hasAuth: false };
      // A bot run skips the server until the operator allows the secret for it.
      const name = s.authSecretRef.startsWith("secret:") ? s.authSecretRef.slice("secret:".length) : "";
      const allowed = !!name && (await store.secretScopes.allowed(name, `mcp:${s.id}`));
      return allowed
        ? { auth: s.auth, hasAuth: true }
        : { auth: s.auth, hasAuth: false, secretAllowed: false, operatorRuns: `deepbots secret-scope ${name || "<NOME>"} mcp:${s.id}` };
    }
    const status = (await store.mcpOAuth.get(s.id))?.status ?? "login_required";
    return { auth: "oauth", status, hasAuth: status === "connected" };
  };

  const listMcpServerTools = tool(
    async ({ serverId, query }: { serverId: string; query?: string }) => {
      const s = await store.mcpServers.get(serverId);
      if (!s) throw new Error(`mcp server ${serverId} not found`);
      if (s.kind === "hosted") {
        const tools = (await store.mcpTools.list(s.id)).map((t) => ({ name: t.name, capability: `mcp:${s.id}/${t.name}` }));
        return json({ serverId, kind: "hosted", tools });
      }
      if (!deps.listExternalTools) throw new Error("listing external tools is not available here");
      const owner = s.scope === "global" ? ARCHITECT_ID : s.scope;
      const all = await deps.listExternalTools(s.id, owner);
      const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const hits = words.length === 0
        ? all
        : all.filter((t) => words.some((w) => `${t.name} ${t.description}`.toLowerCase().includes(w)));
      // A long unfiltered list goes out as names only, so it does not fill the model's context.
      if (words.length === 0 && hits.length > MAX_DESCRIBED) {
        return json({ serverId, kind: "external", total: hits.length, note: "names only: pass query to get descriptions", tools: hits.map((t) => t.name) });
      }
      const tools = hits.map((t) => ({ ...t, capability: `mcp:${s.id}/${t.name}` }));
      return json({ serverId, kind: "external", total: all.length, tools });
    },
    {
      name: "list_mcp_server_tools",
      description: "Connect to one MCP server with its own auth and list its tools (name, description, capability). Read only: grants nothing. Use it before granting external tools by name. A long list comes as names only: pass query to filter and get descriptions.",
      schema: z.object({
        serverId: z.string(),
        query: z.string().optional().describe("words to match in tool names and descriptions (any word matches)"),
      }),
    },
  );

  const listCapabilities = tool(
    async () => {
      const servers = [];
      for (const s of await store.mcpServers.list()) {
        servers.push({
          id: s.id, name: s.name, kind: s.kind, scope: showScope(s.scope),
          ...(s.kind === "external"
            ? { ...(await externalAuth(s)), tools: "not stored: call list_mcp_server_tools, then grant external tools by name" }
            : { tools: (await store.mcpTools.list(s.id)).map((t) => ({ name: t.name, kind: t.kind })) }),
        });
      }
      const botList = [];
      for (const b of await store.bots.list()) {
        botList.push({ id: b.id, name: b.name, purpose: b.purpose, grant: await store.grants.list(b.id) });
      }
      return json({ grammar: GRAMMAR, globalDeny: await store.globalPolicy.denies(), servers, bots: botList });
    },
    {
      name: "list_capabilities",
      description: "Capability grammar, global deny list, MCP catalog (servers and tool names) and existing bots with their grants.",
      schema: z.object({}),
    },
  );

  const createBot = tool(
    async ({ name, purpose, systemPrompt, model }) => {
      const id = `${slugify(name, 35) || "bot"}-${(deps.idSuffix ?? (() => randomBytes(2).toString("hex")))()}`;
      if (id === ARCHITECT_ID || await store.bots.get(id)) throw new Error(`bot id ${id} already exists, try again`);
      await ensureWorkspace(deps.dataDir, id);
      const bot = await store.bots.create({ id, name, purpose, systemPrompt, model: model ?? "" });
      return json({ botId: bot.id, grant: [] });
    },
    {
      name: "create_bot",
      description: "Create a bot with zero capabilities. Returns its id.",
      schema: z.object({
        name: z.string().min(1), purpose: z.string(), systemPrompt: z.string(),
        model: z.string().optional().describe("model name; default is the platform model"),
      }),
    },
  );

  const grant = tool(
    async ({ botId, capabilities }) => {
      await requireBot(botId);
      const caps = parseAll(capabilities);
      // Sequential, and every check passes before any write: a failing check leaves the grant alone.
      for (const c of caps) await checkMcpGrant(botId, c);
      for (const c of caps) await checkApprovalGrant(botId, c, caps);
      // Audit row and grant rows commit together: no audit, no grant.
      await store.atomic.addGrantsAudited(botId, caps, "architect", draft("grant", botId, "grant", { capabilities: caps }));
      return json({ botId, grant: await store.grants.list(botId) });
    },
    {
      name: "grant",
      description: "Add capabilities to a bot's grant.",
      schema: z.object({ botId: z.string(), capabilities: z.array(z.string()).min(1) }),
    },
  );

  const revoke = tool(
    async ({ botId, capabilities }) => {
      await requireBot(botId);
      const caps = parseAll(capabilities);
      const gates = caps.filter((c) => parseCapability(c).kind === "approval");
      if (deps.requireApproval && gates.length) {
        throw new Error(`revoke cannot remove ${gates.join(", ")}: dropping an approval gate widens access; the operator must do it`);
      }
      await store.atomic.removeGrantsAudited(botId, caps, draft("revoke", botId, "revoke", { capabilities: caps }));
      return json({ botId, grant: await store.grants.list(botId) });
    },
    {
      name: "revoke",
      description: "Remove capabilities from a bot's grant. Never waits for approval. Cannot remove approval: gates while approval is required.",
      schema: z.object({ botId: z.string(), capabilities: z.array(z.string()).min(1) }),
    },
  );

  const setSubagents = tool(
    async ({ botId, subagents }) => {
      await requireBot(botId);
      const subs = parseSubagents(subagents);
      const grant = await store.grants.list(botId);
      for (const s of subs) {
        for (const c of s.capabilities) {
          const p = parseCapability(c);
          if (p.kind === "subagents" || p.kind === "approval") throw new Error(`subagent ${s.name}: ${c} is not allowed for a subagent`);
          if (!coveredBy(c, grant)) throw new Error(`subagent ${s.name}: ${c} is outside the grant of ${botId}`);
        }
      }
      if (new Set(subs.map((s) => s.name)).size !== subs.length) throw new Error("subagent names must be unique");
      await store.bots.setSubagents(botId, subs);
      return json({ botId, subagents: subs.map((s) => s.name) });
    },
    {
      name: "set_subagents",
      description: "Replace a bot's subagents. Each subagent capability must be inside the bot grant. The bot needs the `subagents` capability to use them.",
      schema: z.object({ botId: z.string(), subagents: z.array(SubagentSchema) }),
    },
  );

  const createMcpServer = tool(
    async ({ name, scope }) => {
      const id = await serverId(name);
      const s = await store.mcpServers.create({ id, name, kind: "hosted", scope: await toScope(scope) });
      await deps.refreshSecrets();
      return json({ serverId: s.id, kind: s.kind, scope: showScope(s.scope) });
    },
    {
      name: "create_mcp_server",
      description: "Create an empty hosted MCP server. Global scope is a catalog entry, not a grant.",
      schema: z.object({ name: z.string().min(1), scope: z.string().describe('"global" or "bot:<botId>"') }),
    },
  );

  const addMcpTool = tool(
    async ({ serverId: id, name, kind, spec }) => {
      const server = await store.mcpServers.get(id);
      if (!server) throw new Error(`mcp server ${id} not found`);
      if (server.kind !== "hosted") throw new Error(`mcp server ${id} is ${server.kind}; tools can be added only to hosted servers`);
      if (!TOOL_NAME.test(name)) throw new Error(`tool name must match ${TOOL_NAME}`);
      const parsed = (kind === "http" ? HttpSpec : ScriptSpec).safeParse(spec);
      if (!parsed.success) throw new Error(`invalid ${kind} spec: ${zodMessage(parsed.error)}`);
      const value = { inputSchema: DEFAULT_INPUT_SCHEMA, ...parsed.data };
      await store.mcpTools.upsert({ serverId: id, name, kind, spec: value });
      return json({ serverId: id, tool: name, capability: `mcp:${id}/${name}` });
    },
    {
      name: "add_mcp_tool",
      description:
        "Add or replace a tool on a hosted MCP server. http spec: { method, urlTemplate (https, {field} placeholders), allowedHosts (lowercase, non-empty), headers? (values must be secret:<NAME>, except literal Accept, Content-Type, User-Agent), inputSchema? }. script spec: { code, timeoutSec (1.." +
        `${MAX_SCRIPT_TIMEOUT_SEC}), inputSchema? }.`,
      schema: z.object({
        serverId: z.string(), name: z.string(), kind: z.enum(["http", "script"]),
        spec: z.record(z.string(), z.unknown()),
      }),
    },
  );

  const connectMcpServer = tool(
    async ({ name, url, authSecretRef, auth, scopes, scope }) => {
      let u: URL;
      try { u = new URL(url); } catch { throw new Error(`invalid url: ${url}`); }
      const local = deps.allowLocalHttpMcp && u.protocol === "http:" && u.hostname === "127.0.0.1";
      if (u.protocol !== "https:" && !local) throw new Error("the url must be https");
      if (u.username || u.password) throw new Error("the url must not hold credentials; use authSecretRef");
      if (authSecretRef !== undefined && !SECRET_REF.test(authSecretRef)) {
        throw new Error("authSecretRef must be secret:<NAME> with NAME in [A-Z0-9_]");
      }
      const mode = auth ?? (authSecretRef !== undefined ? "secret" : "none");
      if (mode === "secret" && authSecretRef === undefined) throw new Error("auth secret needs authSecretRef");
      if (mode === "none" && authSecretRef !== undefined) throw new Error("auth none does not take authSecretRef");
      if (mode === "oauth") {
        if (authSecretRef !== undefined) throw new Error("auth oauth does not take authSecretRef");
        if (!deps.oauthEnabled) throw new Error("OAuth is off: set DEEPBOTS_OAUTH_KEY");
      }
      if (scopes !== undefined) {
        if (mode !== "oauth") throw new Error("scopes need auth oauth");
        if (scopes.some((x) => x === "" || /\s/.test(x))) throw new Error("each scope must be a non-empty string without spaces");
      }
      const id = await serverId(name);
      const s = await store.mcpServers.create({
        id, name, kind: "external", scope: await toScope(scope), url: u.toString(), authSecretRef: authSecretRef ?? null,
        auth: mode, ...(mode === "oauth" ? { oauthScopes: scopes } : {}),
      });
      if (mode === "oauth") {
        return json({ serverId: s.id, kind: s.kind, auth: "oauth", status: "login_required", scope: showScope(s.scope) });
      }
      // The new auth ref is masked from the very next response, not 30 s later.
      await deps.refreshSecrets();
      return json({ serverId: s.id, kind: s.kind, scope: showScope(s.scope), note: "grant external tools by name: mcp:<serverId>/<tool>" });
    },
    {
      name: "connect_mcp_server",
      description: "Register an external MCP server by https url. auth: none, secret (needs authSecretRef) or oauth (the operator logs in; optional scopes). Default: secret when authSecretRef is set, else none.",
      schema: z.object({
        name: z.string().min(1), url: z.string(),
        authSecretRef: z.string().optional().describe("secret:<NAME>, never the secret value"),
        auth: z.enum(["none", "secret", "oauth"]).optional(),
        scopes: z.array(z.string()).optional().describe("OAuth scopes that replace the server default; only with auth oauth"),
        scope: z.string().describe('"global" or "bot:<botId>"'),
      }),
    },
  );

  const createAutomation = tool(
    async ({ botId, schedule, message, toolsAllow, session, delivery }) => {
      await requireBot(botId);
      const at = now();
      validateSchedule(schedule as Schedule, at);
      const grant = await store.grants.list(botId);
      const allow = parseAll(toolsAllow ?? []);
      for (const c of allow) if (!coveredBy(c, grant)) throw new Error(`toolsAllow entry ${c} is outside the grant of ${botId}`);
      if (schedule.kind === "event") {
        // An external sender writes part of the prompt: the run must be narrowed and must not land in
        // the bot's main thread, where every later run would read the untrusted payload.
        if (!allow.length) throw new Error("an event automation needs a non-empty toolsAllow: the payload is untrusted");
        if (session === "main") throw new Error("an event automation runs in an isolated session");
      }
      const d = delivery ?? { mode: "none" as const };
      if (d.mode === "webhook") {
        if (!d.url) throw new Error("webhook delivery needs an https url");
        await assertWebhookUrl(d.url, deps.webhook);
      }
      const a = await store.automations.create({
        botId, owner: ARCHITECT_ID, schedule, message, toolsAllow: allow, session: session ?? "isolated",
        delivery: d, limits: {}, nextRunAt: nextRunAt(schedule as Schedule, at),
      });
      const hookNote = schedule.kind === "event"
        ? { note: `inert until the operator scopes the secret: deepbots secret-scope <NAME> hook:${a.id}; then the sender signs POST /hooks/${a.id}` }
        : {};
      return json({ automationId: a.id, nextRunAt: a.nextRunAt, ...hookNote });
    },
    {
      name: "create_automation",
      description: "Schedule a bot run. toolsAllow can only narrow the bot grant ([] = no narrowing).",
      schema: z.object({
        botId: z.string(), schedule: ScheduleSchema, message: z.string().min(1),
        toolsAllow: z.array(z.string()).optional(),
        session: z.enum(["main", "isolated"]).optional().describe("default isolated"),
        delivery: z.object({ mode: z.enum(["none", "webhook"]), url: z.string().optional() }).optional(),
      }),
    },
  );

  const requireAutomation = async (id: string) => {
    if (!(await store.automations.get(id))) throw new Error(`automation ${id} not found`);
  };
  const pauseAutomation = tool(
    async ({ id }) => { await requireAutomation(id); await store.automations.setEnabled(id, false); return json({ id, enabled: false }); },
    { name: "pause_automation", description: "Disable an automation.", schema: z.object({ id: z.string() }) },
  );
  const deleteAutomation = tool(
    async ({ id }) => { await requireAutomation(id); await store.automations.delete(id); return json({ id, deleted: true }); },
    { name: "delete_automation", description: "Delete an automation.", schema: z.object({ id: z.string() }) },
  );

  const runBot = tool(
    async ({ botId, message }) => {
      await requireBot(botId);
      // Isolated: a pending approval on the bot's main thread does not block a quick test.
      const out = await deps.runner.run(botId, { message, initiator: "architect", session: "isolated" });
      return json({ status: out.status, reply: out.reply ?? "", ...(out.approvalId ? { approvalId: out.approvalId } : {}) });
    },
    {
      name: "run_bot",
      description: "Run a bot once with a test message, in an isolated session. Returns status and reply.",
      schema: z.object({ botId: z.string(), message: z.string().min(1) }),
    },
  );

  return [
    listCapabilities, listMcpServerTools, createBot, grant, revoke, setSubagents, createMcpServer, addMcpTool, connectMcpServer,
    createAutomation, pauseAutomation, deleteAutomation, runBot,
  ] as unknown as StructuredTool[];
}
