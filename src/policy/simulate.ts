import {
  effectiveCapabilities, globCovers, parseCapability, toolNamesFor, type Capability,
} from "./capabilities.ts";

/**
 * The rule that decided a simulated call. `approval_required` is an allowed call that waits for a
 * human; every other rule is a denial.
 */
export type SimulationRule =
  | "not_granted"
  | `global_deny:${string}`
  | "fs.write_requires_fs.read"
  | "narrowed_by_toolsAllow"
  | "no_subagents_declared"
  | "subagents_not_covered"
  | "approval_required";

export type SimulationDecision = {
  decision: "allowed" | "denied";
  /** Null for a plain allow. */
  rule: SimulationRule | null;
  /** Capabilities that unlock the target (for a tool) or the queried capability itself. */
  capabilities: Capability[];
};

export type PolicyInput = {
  grant: Capability[];
  globalDeny: Capability[];
  /** Automation narrowing. Undefined means no narrowing. */
  toolsAllow?: Capability[];
  /** MCP tool catalogue: tool names of a hosted server (empty for an external one). */
  mcpToolsOf: (serverId: string) => string[];
  /**
   * Tool names gated by `approval:` entries of `grant`. Inject the factory's `resolveGates` to match
   * the runtime exactly; the default gates exact names and remaps a bare MCP tool name (fail closed).
   */
  gatedTools?: (grant: Capability[]) => ReadonlySet<string>;
  /**
   * Whether the bot declares subagents. The factory builds `task` only when it does. Undefined means
   * unknown and keeps `task` wherever `subagents` is held.
   */
  declaresSubagents?: boolean;
};

export type SimulationInput = PolicyInput & {
  /** What-if: capabilities added to the grant copy. Nothing is saved. */
  add?: Capability[];
  /** What-if: capabilities removed from the grant copy (exact match). Wins over `add`. */
  remove?: Capability[];
  tool?: string;
  capability?: Capability;
};

export type Simulation = {
  /** The grant after the what-if changes. */
  grant: Capability[];
  effective: Capability[];
  /** Tool names the bot would see (built-in, host git, `<serverId>_<tool>`). */
  tools: string[];
  /** Visible tools that wait for human approval. */
  gated: string[];
  decision?: SimulationDecision & { target: string; kind: "tool" | "capability" };
};

/** The grant after a what-if: exact-string add and remove, like `grants.add/remove`. */
export function applyWhatIf(grant: Capability[], add: Capability[] = [], remove: Capability[] = []): Capability[] {
  [...grant, ...add, ...remove].forEach(parseCapability);
  const out = grant.filter((c) => !remove.includes(c));
  for (const c of add) if (!out.includes(c) && !remove.includes(c)) out.push(c);
  return out.sort();
}

const effective = (input: PolicyInput) => effectiveCapabilities({
  grant: input.grant, toolsAllow: input.toolsAllow, globalDeny: input.globalDeny, mcpToolsOf: input.mcpToolsOf,
});

/** Grant with every `mcp:<s>/*` replaced by the catalogue tools; other entries pass through. */
function expandGrant(grant: Capability[], mcpToolsOf: (s: string) => string[]): Capability[] {
  return grant.flatMap((c) => {
    const p = parseCapability(c);
    return p.kind === "mcp" && p.tool === "*" ? mcpToolsOf(p.serverId).map((t) => `mcp:${p.serverId}/${t}`) : [c];
  });
}

const mcpToolName = (c: Capability): string | null => {
  const p = parseCapability(c);
  return p.kind === "mcp" && p.tool !== "*" ? `${p.serverId}_${p.tool}` : null;
};

/** True when `out` (an effective set) holds `c`, or for host.git a pattern that covers it. */
function holds(c: Capability, out: Capability[], mcpToolsOf: (s: string) => string[]): boolean {
  const p = parseCapability(c);
  if (p.kind === "host.git") {
    return out.some((x) => {
      const xp = parseCapability(x);
      return xp.kind === "host.git" && globCovers(xp.pattern, p.pattern);
    });
  }
  if (p.kind === "mcp" && p.tool === "*") {
    const all = mcpToolsOf(p.serverId).map((t) => `mcp:${p.serverId}/${t}`);
    return all.length > 0 && all.every((x) => out.includes(x));
  }
  return out.includes(c);
}

/**
 * Decides one capability. Each rule is found by calling `effectiveCapabilities` with one input
 * switched on at a time, so the simulator never re-implements the intersection or the deny.
 * Order: not_granted, global_deny:<cap>, fs.write_requires_fs.read, narrowed_by_toolsAllow.
 */
export function decideCapability(c: Capability, input: PolicyInput): SimulationDecision {
  const p = parseCapability(c);
  const denied = (rule: SimulationRule): SimulationDecision => ({ decision: "denied", rule, capabilities: [c] });
  // Gates come from the grant and are never narrowed (see buildBotAgent).
  if (p.kind === "approval") return input.grant.includes(c) ? { decision: "allowed", rule: null, capabilities: [c] } : denied("not_granted");

  const fsWrite = c === "fs.write";
  // fs.write is dropped without fs.read: let fs.read ride along so a probe sees only the rule under test.
  const probe = (grant: Capability[], toolsAllow: Capability[] | undefined, globalDeny: Capability[]) => holds(c, effectiveCapabilities({
    grant: fsWrite ? [...grant, "fs.read"] : grant,
    toolsAllow: toolsAllow && (fsWrite ? [...toolsAllow, "fs.read"] : toolsAllow),
    globalDeny: fsWrite ? globalDeny.filter((d) => d !== "fs.read") : globalDeny,
    mcpToolsOf: input.mcpToolsOf,
  }), input.mcpToolsOf);

  if (!probe(input.grant, [c], [])) return denied("not_granted");
  for (const d of input.globalDeny) if (!probe([c], undefined, [d])) return denied(`global_deny:${d}`);
  const out = effective(input);
  if (fsWrite && !out.includes("fs.read")) return denied("fs.write_requires_fs.read");
  if (input.toolsAllow && !probe([c], input.toolsAllow, [])) return denied("narrowed_by_toolsAllow");
  if (!holds(c, out, input.mcpToolsOf)) return denied("not_granted"); // unreachable today; fail closed
  return { decision: "allowed", rule: null, capabilities: [c] };
}

/** Default gate resolver: exact tool names, and a bare MCP tool name gates every `<sid>_<name>`. */
function defaultGatedTools(grant: Capability[], mcpToolsOf: (s: string) => string[]): Set<string> {
  const mcpNames = expandGrant(grant, mcpToolsOf).map(mcpToolName).filter((n): n is string => n !== null);
  const gated = new Set<string>();
  for (const c of grant) {
    const p = parseCapability(c);
    if (p.kind !== "approval") continue;
    gated.add(p.tool);
    if (toolNamesFor(grant).has(p.tool) || mcpNames.includes(p.tool)) continue;
    for (const n of mcpNames) if (n.slice(n.indexOf("_") + 1) === p.tool) gated.add(n);
  }
  return gated;
}

const gatedOf = (input: PolicyInput) => input.gatedTools?.(input.grant) ?? defaultGatedTools(input.grant, input.mcpToolsOf);

/**
 * Decides one tool name. The candidates are the grant entries that unlock it: built-in names via
 * `toolNamesFor`, MCP names by building `<serverId>_<tool>` from the grant (never by splitting on
 * `_`, ids may hold one). Allowed when any candidate is allowed; otherwise the most specific denial.
 */
export function decideTool(tool: string, input: PolicyInput): SimulationDecision {
  if (tool === "task" && input.declaresSubagents === false) {
    return { decision: "denied", rule: "no_subagents_declared", capabilities: [] };
  }
  const candidates = expandGrant(input.grant, input.mcpToolsOf).filter((c) => {
    const name = mcpToolName(c);
    if (name !== null) return name === tool;
    return toolNamesFor([c]).has(tool);
  });
  // Tool names come only from toolNamesFor over the grant, never from a fixed list, so a capability
  // added to capabilities.ts later is understood here without changes.
  if (!candidates.length) return { decision: "denied", rule: "not_granted", capabilities: [] };
  // Visibility comes from the effective set, as in the factory: a host.git grant narrowed by
  // toolsAllow to a smaller pattern still unlocks git_clone.
  const eff = effective(input);
  const unlocking = eff.filter((c) => {
    const name = mcpToolName(c);
    return name !== null ? name === tool : toolNamesFor([c]).has(tool);
  });
  if (unlocking.length) {
    return { decision: "allowed", rule: gatedOf(input).has(tool) ? "approval_required" : null, capabilities: unlocking };
  }
  const decisions = candidates.map((c) => decideCapability(c, input));
  const rule = decisions.find((d) => d.decision === "denied" && d.rule !== "not_granted")?.rule ?? "not_granted";
  return { decision: "denied", rule, capabilities: candidates };
}

/**
 * The denial rule for a tool the runtime refused, or undefined when the policy would allow it (a
 * tool not built for this run, e.g. `task` with no subagents). Used by the policy middleware.
 */
export function denialRule(tool: string, input: PolicyInput): SimulationRule | undefined {
  const d = decideTool(tool, input);
  return d.decision === "denied" ? d.rule ?? "not_granted" : undefined;
}

/** Full simulation: what-if grant, effective capabilities, visible tools and an optional decision. */
export function simulatePolicy(input: SimulationInput): Simulation {
  input.globalDeny.forEach(parseCapability);
  input.toolsAllow?.forEach(parseCapability);
  const grant = applyWhatIf(input.grant, input.add, input.remove);
  const policy: PolicyInput = {
    grant, globalDeny: input.globalDeny, toolsAllow: input.toolsAllow, mcpToolsOf: input.mcpToolsOf,
    gatedTools: input.gatedTools, declaresSubagents: input.declaresSubagents,
  };
  const eff = effective(policy);
  const tools = new Set(toolNamesFor(eff));
  if (input.declaresSubagents === false) tools.delete("task");
  for (const c of eff) {
    const n = mcpToolName(c);
    if (n) tools.add(n);
  }
  const gatedSet = gatedOf(policy);
  const out: Simulation = {
    grant, effective: eff, tools: [...tools].sort(), gated: [...tools].filter((t) => gatedSet.has(t)).sort(),
  };
  if (input.capability !== undefined) {
    out.decision = { target: input.capability, kind: "capability", ...decideCapability(input.capability, policy) };
  } else if (input.tool !== undefined) {
    out.decision = { target: input.tool, kind: "tool", ...decideTool(input.tool, policy) };
  }
  return out;
}
