import { join } from "node:path";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { StructuredTool } from "@langchain/core/tools";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";
import type { Tracer } from "@opentelemetry/api";
import {
  createFilesystemMiddleware, createPatchToolCallsMiddleware, createSubAgentMiddleware, type SubAgent,
} from "deepagents";
import { createAgent, humanInTheLoopMiddleware, todoListMiddleware, type AgentMiddleware } from "langchain";
import { databaseSecrets, oauthKeySecrets, resolveSecret, type Config } from "../config/env.ts";
import { rankCoveringGitSecrets, type HostExecutor } from "../host/actions.ts";
import { hostTools } from "../host/tools.ts";
import { memoryPromptBlock, memoryTools } from "../memory/memory.ts";
import { BrowserHost, browserTools } from "../browser/tools.ts";
import { buildBotMcpTools, type BotMcpTools } from "../mcp/client.ts";
import { unseal } from "../mcp/oauth/seal.ts";
import {
  CapabilityError, effectiveCapabilities, globCovers, hostGitDenyPatterns, parseCapability, toolNamesFor,
  type Capability,
} from "../policy/capabilities.ts";
import { policyMiddleware } from "../policy/middleware.ts";
import type { SecretCache } from "../policy/secret-cache.ts";
import { denialRule } from "../policy/simulate.ts";
import type { SandboxProvider } from "../sandbox/provider.ts";
import { registerSkillTools } from "../skills/tools.ts";
import type { Coordination } from "../coordination/port.ts";
import type { Store } from "../store/port.ts";
import type { AuditEntry, Bot } from "../store/types.ts";

export const DEFAULT_MAX_STEPS = 50;
const SANDBOX_MEMORY_MB = 512;
const SANDBOX_CPUS = 1;

/** A declared subagent. Its capabilities must sit inside the parent's grant. */
export type Subagent = { name: string; description: string; systemPrompt: string; capabilities: Capability[] };

/** What the runner invokes. `createAgent(...).withConfig(...)` satisfies it. */
export type BotAgent = { invoke(input: unknown, config?: Record<string, unknown>): Promise<any> };
export type BuiltAgent = { agent: BotAgent; close(): Promise<void>; secrets?: string[] };
export type CustomBuilder = (ctx: { runId: string; initiator: string; threadId: string }) => Promise<{ agent: any; close(): Promise<void> }>;

export type FactoryDeps = {
  store: Store;
  /** Thread locks. Every BotRunner of one process must share the same instance. */
  coordination: Coordination;
  cfg: Config;
  sandboxes: SandboxProvider;
  host: HostExecutor;
  model: (override?: string) => BaseChatModel;
  checkpointer: BaseCheckpointSaver;
  tracer: Tracer;
  /** Env used to resolve secret refs (MCP auth, masking). Defaults to process env via `resolveSecret`. */
  env?: NodeJS.ProcessEnv;
  /** Per-run step budget; recursionLimit is twice this. Default 50. */
  maxSteps?: number;
  /** Agents built outside the bot factory (Task 10 registers `architect`). Same runner path. */
  customBuilders?: Map<string, CustomBuilder>;
  /** Base url of the hosted MCP endpoint. Default `http://127.0.0.1:<cfg.mcpPort>`. */
  mcpBaseUrl?: string;
  /**
   * The process masking cache: every secret value the process could hand out, masked in every run
   * on top of the bot's own secrets (operator text and model output can hold any of them). Values
   * resolved for MCP auth are remembered in it, and architect writes that add an MCP server refresh it.
   */
  secretCache: SecretCache;
};

/** The SQLite checkpointer shared by every bot thread (`<dataDir>/checkpoints.sqlite`). */
export function createCheckpointer(cfg: Pick<Config, "dataDir">): SqliteSaver {
  return SqliteSaver.fromConnString(join(cfg.dataDir, "checkpoints.sqlite"));
}

/**
 * Store-backed tool lists of the hosted MCP servers named in `caps`, read once, for wildcard
 * expansion. The returned lookup is sync; a server not named in `caps` (or with no tools) gives [].
 */
export async function mcpToolsOfStore(store: Store, caps: Iterable<Capability>): Promise<(serverId: string) => string[]> {
  const lists = new Map<string, string[]>();
  for (const c of caps) {
    let p;
    try { p = parseCapability(c); } catch { continue; }
    if (p.kind !== "mcp" || lists.has(p.serverId)) continue;
    lists.set(p.serverId, (await store.mcpTools.list(p.serverId)).map((t) => t.name));
  }
  return (serverId) => lists.get(serverId) ?? [];
}

/** Validates the raw `subagents_json` of a bot. Throws on a malformed entry. */
export function parseSubagents(raw: unknown[]): Subagent[] {
  return raw.map((s, i) => {
    const o = s as Partial<Subagent> | null;
    if (
      !o || typeof o.name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(o.name) ||
      typeof o.description !== "string" || typeof o.systemPrompt !== "string" ||
      !Array.isArray(o.capabilities) || o.capabilities.some((c) => typeof c !== "string")
    ) throw new Error(`invalid subagent at index ${i}`);
    return { name: o.name, description: o.description, systemPrompt: o.systemPrompt, capabilities: [...o.capabilities] };
  });
}

/** True when `cap` is inside `grant` (exact, mcp wildcard, or a covering host.git pattern). */
export function coveredBy(cap: Capability, grant: Capability[]): boolean {
  if (grant.includes(cap)) return true;
  const p = parseCapability(cap);
  if (p.kind === "mcp") return grant.includes(`mcp:${p.serverId}/*`);
  if (p.kind === "host.git") {
    return grant.some((g) => {
      const gp = parseCapability(g);
      return gp.kind === "host.git" && globCovers(gp.pattern, p.pattern);
    });
  }
  return false;
}

/**
 * Env secret values that tools under `caps` could touch: host.git scoped secrets and MCP server
 * auth secrets. Used only for masking; a secret that does not resolve is skipped.
 */
export async function secretsForCaps(store: Store, caps: Capability[], env?: NodeJS.ProcessEnv): Promise<string[]> {
  const out = new Set<string>();
  let gitScopes: { name: string; scope: string }[] | undefined;
  const add = (ref: string) => {
    try { out.add(resolveSecret(ref, env)); } catch { /* unset or invalid: nothing to mask */ }
  };
  for (const c of caps) {
    let p;
    try { p = parseCapability(c); } catch { continue; }
    // Same covering lookup the host executor uses to pick a token, so every usable token is masked.
    if (p.kind === "host.git") {
      gitScopes ??= await store.secretScopes.listByPrefix("host.git:");
      for (const name of rankCoveringGitSecrets(gitScopes, p.pattern)) add(`secret:${name}`);
    }
    if (p.kind === "mcp") {
      const ref = (await store.mcpServers.get(p.serverId))?.authSecretRef;
      if (ref) add(ref);
      for (const name of await store.secretScopes.listByScope(`mcp:${p.serverId}`)) add(`secret:${name}`);
    }
  }
  return [...out];
}

/** Resolves each ref for masking; unset or invalid refs are skipped. */
function resolveForMask(refs: Iterable<string>, env?: NodeJS.ProcessEnv): string[] {
  const out = new Set<string>();
  for (const ref of new Set(refs)) {
    try { out.add(resolveSecret(ref, env)); } catch { /* unset or invalid: nothing to mask */ }
  }
  return [...out];
}

/**
 * Masking values known at startup, kept by the cache whatever its loads do: the API token,
 * OPENAI_API_KEY, GITHUB_TOKEN, the passwords of both database urls and the OAuth key.
 */
export function staticSecrets(cfg: Config, env?: NodeJS.ProcessEnv): string[] {
  return [
    cfg.apiToken,
    ...resolveForMask(["secret:OPENAI_API_KEY", "secret:GITHUB_TOKEN"], env),
    ...databaseSecrets(cfg.databaseUrl),
    ...databaseSecrets(cfg.databaseMigrateUrl),
    ...oauthKeySecrets(cfg.oauthKey),
  ].filter(Boolean);
}

/**
 * The `SecretCache` load: the value of every secret the store cites (each scoped secret name as
 * `secret:NAME`, each MCP server auth ref) and, with `oauthKey`, every stored OAuth access and
 * refresh token. Used only for masking; unset secrets and rows that do not unseal are skipped.
 */
export async function storeSecrets(store: Store, env?: NodeJS.ProcessEnv, oauthKey?: Buffer | null): Promise<string[]> {
  const refs = (await store.secretScopes.names()).map((n) => `secret:${n}`);
  for (const s of await store.mcpServers.list()) if (s.authSecretRef) refs.push(s.authSecretRef);
  const out = resolveForMask(refs, env);
  if (oauthKey) {
    for (const o of await store.mcpOAuth.list()) {
      if (!o.tokens) continue;
      try {
        const t = JSON.parse(unseal(oauthKey, o.tokens)) as { access_token?: unknown; refresh_token?: unknown };
        for (const v of [t.access_token, t.refresh_token]) if (typeof v === "string" && v) out.push(v);
      } catch { /* sealed under another key: only a new login makes it usable, so nothing to mask */ }
    }
  }
  return out;
}

/** The global secrets of `deps`. The cache never throws and never empties because of an error. */
export function globalSecrets(deps: Pick<FactoryDeps, "secretCache">): string[] {
  return deps.secretCache.list();
}

/**
 * `base` plus the cache as it is now. A run's list is built once, but an OAuth refresh mid-run
 * remembers a new token in the cache: every mask of a running bot reads through this.
 */
export function liveSecrets(base: string[], deps: Pick<FactoryDeps, "secretCache">): string[] {
  return [...new Set([...base, ...deps.secretCache.list()])];
}

/**
 * Checks each `approval:<name>` gate against the tool names the full grant can show (built-in, host
 * git, `<serverId>_<tool>`). A gate that names a visible tool is kept. A bare MCP tool name
 * (`approval:search` for a visible `srv_search`) fails closed: every visible `<sid>_search` is gated.
 * Any other gate matches nothing and is reported, so a build never drops it silently.
 */
export function resolveGates(
  grant: Capability[], gates: Iterable<string>, mcpToolsOf: (serverId: string) => string[],
): { gated: Set<string>; unmatched: string[]; remapped: Array<{ gate: string; tools: string[] }> } {
  const visible = toolNamesFor(grant);
  const mcpNames = new Set<string>();
  for (const c of grant) {
    const p = parseCapability(c);
    if (p.kind !== "mcp") continue;
    for (const t of p.tool === "*" ? mcpToolsOf(p.serverId) : [p.tool]) mcpNames.add(`${p.serverId}_${t}`);
  }
  const gated = new Set<string>();
  const unmatched: string[] = [];
  const remapped: Array<{ gate: string; tools: string[] }> = [];
  for (const g of gates) {
    gated.add(g);
    if (visible.has(g) || mcpNames.has(g)) continue;
    const tools = [...mcpNames].filter((n) => n.slice(n.indexOf("_") + 1) === g);
    if (tools.length) { tools.forEach((t) => gated.add(t)); remapped.push({ gate: g, tools }); }
    else unmatched.push(g);
  }
  return { gated, unmatched, remapped };
}

const FS_TOOLS: Record<string, readonly ("ls" | "read_file" | "glob" | "grep" | "write_file" | "edit_file" | "execute")[]> = {
  "fs.read": ["ls", "read_file", "glob", "grep"],
  "fs.write": ["write_file", "edit_file"],
  shell: ["execute"],
};
const needsSandbox = (caps: Capability[]) => caps.some((c) => c in FS_TOOLS);

/**
 * Builds one bot as a plain `createAgent` holding only what `caps` (the run's effective
 * capabilities) unlock. Approval gates come from the stored grant, so `toolsAllow` can never
 * remove one. Subagents are validated against the grant before any resource is acquired.
 */
export async function buildBotAgent(
  deps: FactoryDeps,
  input: { bot: Bot; caps: Capability[]; runId: string; initiator: AuditEntry["initiator"]; grant?: Capability[] },
): Promise<BuiltAgent> {
  const { store, cfg } = deps;
  const { bot, runId, initiator } = input;
  const caps = [...input.caps];
  caps.forEach(parseCapability);
  const grant = input.grant ?? await store.grants.list(bot.id);
  grant.forEach(parseCapability);
  const globalDeny = await store.globalPolicy.denies();
  // Subagent caps need no preload: each must be covered by the grant, so its server is named there.
  const mcpToolsOf = await mcpToolsOfStore(store, [...grant, ...caps, ...globalDeny]);

  // Approval gates: from the grant, never narrowed by toolsAllow. Checked against the full grant
  // (not this run's caps), so a toolsAllow-narrowed run raises no false alarm.
  const gates = new Set<string>();
  for (const c of [...grant, ...caps]) {
    const p = parseCapability(c);
    if (p.kind === "approval") gates.add(p.tool);
  }
  const { gated, unmatched, remapped } = resolveGates(grant, gates, mcpToolsOf);
  const gateAudit = (gate: string, reason: string) => store.audit.append({
    ts: new Date().toISOString(), botId: bot.id, runId, initiator,
    actor: initiator === "architect" ? "architect" : initiator === "scheduled" ? "scheduler" : "operator",
    kind: "tool_denied", tool: `approval:${gate}`, decision: "gate_unmatched", reason,
  });
  for (const g of unmatched) await gateAudit(g, `approval:${g} matches no tool this bot can see; the gate has no effect`);
  for (const r of remapped) await gateAudit(r.gate, `approval:${r.gate} is a bare MCP tool name; gating ${r.tools.join(", ")} instead`);

  // Subagents: shape, then subset of the grant, then intersect with this run's caps.
  const declared = caps.includes("subagents") ? parseSubagents(bot.subagents) : [];
  const subs = declared.map((s) => {
    for (const c of s.capabilities) {
      const p = parseCapability(c);
      if (p.kind === "subagents" || p.kind === "approval") throw new CapabilityError(c);
      if (!coveredBy(c, grant)) throw new CapabilityError(c);
    }
    const subCaps = effectiveCapabilities({ grant: s.capabilities, toolsAllow: caps, globalDeny: [], mcpToolsOf });
    return { spec: s, caps: subCaps };
  });

  const secrets = [...new Set([...globalSecrets(deps), ...await secretsForCaps(store, [...grant, ...caps], deps.env)])];
  const runSecrets = () => liveSecrets(secrets, deps);
  const denyPatterns = hostGitDenyPatterns(globalDeny);

  let mcp: BotMcpTools | undefined;
  // --- browser (item 6) --- launches nothing until the first browser_open
  const browser = new BrowserHost({ executablePath: cfg.browserExecutablePath, headless: cfg.browserHeadless });
  try {
    const sandbox = needsSandbox([...caps, ...subs.flatMap((s) => s.caps)])
      ? await deps.sandboxes.get({
          botId: bot.id,
          workspaceRoot: join(cfg.dataDir, "bots", bot.id, "workspace"),
          image: cfg.sandboxImage,
          memoryMb: SANDBOX_MEMORY_MB,
          cpus: SANDBOX_CPUS,
          network: "none",
        })
      : undefined;
    mcp = caps.some((c) => c.startsWith("mcp:"))
      ? await buildBotMcpTools({
          store, botId: bot.id, caps, env: deps.env, secretCache: deps.secretCache,
          oauthKey: cfg.oauthKey, publicUrl: cfg.publicUrl,
          mcpBaseUrl: deps.mcpBaseUrl ?? `http://127.0.0.1:${cfg.mcpPort}`,
        })
      : undefined;

    const assemble = (set: Capability[], exclude: ReadonlySet<string>) => {
      const allowed = toolNamesFor(set);
      allowed.delete("task"); // added back only for the parent below
      // Skill tools exist only on the parent (registerSkillTools adds them back there), so a subagent
      // call is a refusal, not a call to a tool that is not there.
      for (const n of toolNamesFor(["skills"])) allowed.delete(n);
      const tools: StructuredTool[] = [];
      for (const [name, cap] of mcp?.nameToCap ?? []) {
        if (set.includes(cap)) allowed.add(name);
      }
      for (const t of mcp?.tools ?? []) if (allowed.has(t.name)) tools.push(t);
      const patterns = set.flatMap((c) => {
        const p = parseCapability(c);
        return p.kind === "host.git" ? [p.pattern] : [];
      });
      if (patterns.length) {
        tools.push(...hostTools(deps.host, () => ({ botId: bot.id, patterns, denyPatterns, runId, initiator })));
      }
      if (set.includes("memory")) tools.push(...memoryTools({ store, dataDir: cfg.dataDir, botId: bot.id, runId, initiator, secrets: runSecrets }));
      tools.push(...browserTools(browser, set, globalDeny, runSecrets)); // --- browser (item 6) ---
      for (const n of exclude) allowed.delete(n);
      const middleware: AgentMiddleware[] = [createPatchToolCallsMiddleware() as AgentMiddleware];
      const fsTools = new Set<(typeof FS_TOOLS)[string][number]>();
      for (const c of set) for (const n of FS_TOOLS[c] ?? []) fsTools.add(n);
      if (fsTools.size) {
        fsTools.add("read_file"); // mandatory in any explicit list; the policy layer hides it if not granted
        middleware.push(createFilesystemMiddleware({ backend: sandbox!, tools: [...fsTools] }) as unknown as AgentMiddleware);
      }
      if (set.includes("todo")) middleware.push(todoListMiddleware() as unknown as AgentMiddleware);
      return { allowed, tools, middleware };
    };

    const model = deps.model(bot.model || undefined);
    // The run's caps stand in for toolsAllow: they already are grant ∩ toolsAllow − deny.
    // In a subagent, `set` is the subagent's own grant, so "narrowed" means the parent did not pass it down.
    const policy = (allowed: ReadonlySet<string>, set: Capability[] = caps, sub = false) => policyMiddleware({
      store, botId: bot.id, runId: () => runId, initiator, allowed, secrets: runSecrets, tracer: deps.tracer,
      denialRule: (tool) => {
        const declaresSubagents = subs.length > 0;
        const rule = denialRule(tool, { grant, globalDeny, toolsAllow: set, mcpToolsOf, declaresSubagents });
        if (!sub || rule !== "narrowed_by_toolsAllow") return rule;
        // A subagent refusal: blame the run's own narrowing (an automation's toolsAllow) when the
        // parent could not use the tool either, else the subagent's declared capabilities.
        return denialRule(tool, { grant, globalDeny, toolsAllow: caps, mcpToolsOf, declaresSubagents }) ?? "not_granted_to_subagent";
      },
    });

    const parent = assemble(caps, new Set());
    // --- skills (item 3): parent only; text tools, they never change the policy ---
    if (caps.includes("skills")) await registerSkillTools(parent, { store, botId: bot.id, runId, initiator, secrets: runSecrets });
    if (subs.length) {
      // Subagents run outside the parent's middleware: each gets its own fs + policy layers.
      // A gated tool is dropped from subagents (fail closed): HITL inside a subagent is not wired.
      const subagents: SubAgent[] = subs.map(({ spec, caps: subCaps }) => {
        const a = assemble(subCaps, gated);
        return {
          name: spec.name,
          description: spec.description,
          systemPrompt: spec.systemPrompt,
          model,
          tools: a.tools,
          middleware: [...a.middleware, policy(a.allowed, subCaps, true)] as any,
        };
      });
      parent.middleware.push(createSubAgentMiddleware({
        defaultModel: model, defaultTools: [], defaultMiddleware: null, subagents, generalPurposeAgent: false,
      }) as unknown as AgentMiddleware);
      parent.allowed.add("task");
    }
    const interruptOn = Object.fromEntries([...gated].filter((t) => parent.allowed.has(t)).map((t) => [t, true]));
    if (Object.keys(interruptOn).length) parent.middleware.push(humanInTheLoopMiddleware({ interruptOn }) as unknown as AgentMiddleware);
    parent.middleware.push(policy(parent.allowed));

    const agent = createAgent({
      // The agent name is stamped on AI messages; OpenAI-compatible APIs accept only [A-Za-z0-9_-].
      name: bot.name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "bot",
      model,
      systemPrompt: bot.systemPrompt + (caps.includes("memory") ? memoryPromptBlock(cfg.dataDir, bot.id, secrets) : ""),
      tools: parent.tools,
      middleware: parent.middleware,
      checkpointer: deps.checkpointer,
    } as any).withConfig({ recursionLimit: (deps.maxSteps ?? DEFAULT_MAX_STEPS) * 2 });

    const held = mcp;
    return { agent: agent as BotAgent, secrets, close: async () => { try { await held?.close(); } finally { await browser.close(); } } };
  } catch (err) {
    await mcp?.close().catch(() => {});
    await browser.close(); // --- browser (item 6) ---
    throw err;
  }
}
