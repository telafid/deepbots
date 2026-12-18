/** A capability string granted to a bot, e.g. `fs.read`, `mcp:server/tool`, `host.git:github.com/org/*`. */
export type Capability = string;

export type ParsedCapability =
  | { kind: "fs.read" | "fs.write" | "shell" | "todo" | "subagents" | "memory" | "skills" }
  | { kind: "host.git"; pattern: string }
  | { kind: "mcp"; serverId: string; tool: string /* '*' allowed */ }
  | { kind: "approval"; tool: string }
  | { kind: "browser"; pattern: string /* `*`, `*.host.tld` or `host.tld` */ };

export class CapabilityError extends Error {
  constructor(public readonly capability: string) {
    super(`invalid capability: ${JSON.stringify(capability)}`);
    this.name = "CapabilityError";
  }
}

const SIMPLE = new Set(["fs.read", "fs.write", "shell", "todo", "subagents", "memory", "skills"]);
const ID = /^[A-Za-z0-9_.-]+$/;

export function parseCapability(c: string): ParsedCapability {
  if (typeof c !== "string") throw new CapabilityError(String(c));
  if (SIMPLE.has(c)) return { kind: c as "fs.read" };
  if (c.startsWith("host.git:")) {
    const pattern = c.slice("host.git:".length);
    if (!pattern || /\s/.test(pattern)) throw new CapabilityError(c);
    return { kind: "host.git", pattern };
  }
  if (c.startsWith("mcp:")) {
    const rest = c.slice("mcp:".length);
    const slash = rest.indexOf("/");
    if (slash <= 0) throw new CapabilityError(c);
    const serverId = rest.slice(0, slash);
    const tool = rest.slice(slash + 1);
    if (!ID.test(serverId) || !(tool === "*" || ID.test(tool))) throw new CapabilityError(c);
    return { kind: "mcp", serverId, tool };
  }
  if (c.startsWith("approval:")) {
    const tool = c.slice("approval:".length);
    if (!ID.test(tool)) throw new CapabilityError(c);
    return { kind: "approval", tool };
  }
  if (c.startsWith("browser:")) {
    const pattern = c.slice("browser:".length);
    if (pattern !== "*" && !/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(pattern)) throw new CapabilityError(c);
    return { kind: "browser", pattern };
  }
  throw new CapabilityError(c);
}

/** Glob match where `*` matches any run of characters (including `/`). */
export function globCovers(pattern: string, value: string): boolean {
  const re = new RegExp("^" + pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
  return re.test(value);
}

/** Expand every `mcp:<s>/*` into concrete `mcp:<s>/<tool>` entries; other capabilities pass through. */
function expand(caps: Capability[], mcpToolsOf: (serverId: string) => string[]): Capability[] {
  const out: Capability[] = [];
  for (const c of caps) {
    const p = parseCapability(c);
    const items = p.kind === "mcp" && p.tool === "*" ? mcpToolsOf(p.serverId).map((t) => `mcp:${p.serverId}/${t}`) : [c];
    for (const i of items) {
      parseCapability(i);
      if (!out.includes(i)) out.push(i);
    }
  }
  return out;
}

const gitPattern = (c: Capability): string | null => {
  const p = parseCapability(c);
  return p.kind === "host.git" ? p.pattern : null;
};

/** Patterns of the `host.git:` entries in a global deny list. The host executor rejects URLs matching them. */
export function hostGitDenyPatterns(globalDeny: Capability[]): string[] {
  return globalDeny.map(gitPattern).filter((p): p is string => p !== null);
}

/**
 * Effective capabilities: `grant ∩ toolsAllow` (when given), minus everything matched by `globalDeny`.
 * Every `mcp:<s>/*` is first expanded through `mcpToolsOf`, so the output never holds an mcp wildcard.
 * A deny `mcp:<s>/*` also removes every `mcp:<s>/<x>` by server id, independent of the expansion.
 * For `host.git`, the intersection keeps the narrower of two patterns when one covers the other;
 * a deny pattern that covers a grant pattern removes it. `fs.write` without `fs.read` is dropped.
 * Invalid entries throw `CapabilityError`.
 */
export function effectiveCapabilities(input: {
  grant: Capability[];
  toolsAllow?: Capability[];
  globalDeny: Capability[];
  mcpToolsOf: (serverId: string) => string[];
}): Capability[] {
  const grant = expand(input.grant, input.mcpToolsOf);
  const allow = input.toolsAllow ? expand(input.toolsAllow, input.mcpToolsOf) : undefined;
  // Wildcard denies are read before expansion: an external server has no stored tool list (R12),
  // so `mcp:<s>/*` must remove every `mcp:<s>/<x>` by server id, whatever mcpToolsOf returns.
  const denyMcpServers = new Set(input.globalDeny.flatMap((c) => {
    const p = parseCapability(c);
    return p.kind === "mcp" && p.tool === "*" ? [p.serverId] : [];
  }));
  const deny = expand(input.globalDeny, input.mcpToolsOf);
  const denyGit = hostGitDenyPatterns(deny);

  const intersected: Capability[] = [];
  const add = (c: Capability) => { if (!intersected.includes(c)) intersected.push(c); };
  for (const g of grant) {
    if (!allow) { add(g); continue; }
    const gp = gitPattern(g);
    if (gp === null) { if (allow.includes(g)) add(g); continue; }
    for (const a of allow) {
      const ap = gitPattern(a);
      if (ap === null) continue;
      if (globCovers(gp, ap)) add(a);
      else if (globCovers(ap, gp)) add(g);
    }
  }

  const out = intersected.filter((c) => {
    const gp = gitPattern(c);
    if (gp !== null) return !denyGit.some((d) => globCovers(d, gp));
    const p = parseCapability(c);
    if (p.kind === "mcp" && denyMcpServers.has(p.serverId)) return false;
    return !deny.includes(c);
  });
  return out.includes("fs.read") ? out : out.filter((c) => c !== "fs.write");
}

const BUILTIN: Record<string, string[]> = {
  "fs.read": ["ls", "read_file", "glob", "grep"],
  "fs.write": ["write_file", "edit_file"],
  shell: ["execute"],
  todo: ["write_todos"],
  subagents: ["task"],
  memory: ["memory_read", "memory_append"],
  skills: ["list_skills", "load_skill", "propose_skill"],
  browser: ["browser_open", "browser_snapshot", "browser_click", "browser_type"],
};

/** Host git tool names, unlocked by any `host.git:` capability. */
export const HOST_GIT_TOOLS = ["git_clone", "git_pull"] as const;

/** Every built-in and host tool name a bot can be given. MCP tools are named `<serverId>_<tool>`. */
export const BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([...Object.values(BUILTIN).flat(), ...HOST_GIT_TOOLS]);

/** Built-in tool names unlocked by `caps`. MCP tool names are added by the bot factory. */
export function toolNamesFor(caps: Capability[]): Set<string> {
  const names = new Set<string>();
  for (const c of caps) {
    const p = parseCapability(c);
    if (p.kind === "host.git") { for (const n of HOST_GIT_TOOLS) names.add(n); continue; }
    for (const n of BUILTIN[p.kind] ?? []) names.add(n);
  }
  return names;
}
