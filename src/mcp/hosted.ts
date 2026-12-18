import type { Hono } from "hono";
import {
  createMcpHandler, fromJsonSchema, hostHeaderValidationResponse, localhostAllowedHostnames, McpServer,
  type CallToolResult, type JsonSchemaType,
} from "@modelcontextprotocol/server";
import type { Store } from "../store/port.ts";
import { MCP_SERVER_ID, type McpTool } from "../store/types.ts";
import { effectiveCapabilities, parseCapability } from "../policy/capabilities.ts";
import { SECRET_HEADER } from "../config/env.ts";
import { resolveKnownSecret, type SecretCache } from "../policy/secret-cache.ts";
import type { EphemeralResult, EphemeralRun } from "../sandbox/provider.ts";

export type JSONSchema = Record<string, unknown>;
export type HttpToolSpec = {
  method: "GET" | "POST" | "PUT" | "DELETE";
  urlTemplate: string;
  headers?: Record<string, string /* literal or secret:NAME */>;
  inputSchema: JSONSchema;
  allowedHosts: string[];
};
export type ScriptToolSpec = {
  code: string /* JS, reads JSON from stdin, writes result to stdout */;
  inputSchema: JSONSchema;
  timeoutSec: number;
};

export type HostedMcpDeps = {
  store: Store;
  /** Runs `script` tools. Only `runEphemeral` is used (see DockerSandboxProvider). */
  sandbox: { runEphemeral(run: EphemeralRun): Promise<EphemeralResult> };
  sandboxImage: string;
  /** Env used to resolve `secret:` headers. Defaults to resolveSecret's own default. */
  env?: NodeJS.ProcessEnv;
  /** The process masking cache: each resolved header secret is remembered in it. */
  secretCache: SecretCache;
  /** Injected for tests; defaults to global fetch. */
  fetch?: typeof fetch;
};

export const MAX_OUTPUT_CHARS = 100_000;
const HTTP_TIMEOUT_MS = 15_000;
const SECRET_PREFIX = "secret:";

const text = (t: string, isError = false): CallToolResult => ({
  content: [{ type: "text", text: t.slice(0, MAX_OUTPUT_CHARS) }],
  ...(isError ? { isError: true } : {}),
});

/** Tool names of `serverId` the bot may use right now, recomputed from the store. */
export async function allowedTools(store: Store, botId: string, serverId: string): Promise<McpTool[]> {
  const tools = await store.mcpTools.list(serverId);
  const grant = await store.grants.list(botId);
  const globalDeny = await store.globalPolicy.denies();
  // effectiveCapabilities is sync: read every server the grant or the deny list names first.
  const lists = new Map<string, string[]>();
  for (const c of [...grant, ...globalDeny]) {
    let p;
    try { p = parseCapability(c); } catch { continue; } // effectiveCapabilities refuses it below
    if (p.kind !== "mcp" || lists.has(p.serverId)) continue;
    lists.set(p.serverId, (await store.mcpTools.list(p.serverId)).map((t) => t.name));
  }
  let caps: string[];
  try {
    caps = effectiveCapabilities({ grant, globalDeny, mcpToolsOf: (id) => lists.get(id) ?? [] });
  } catch {
    return []; // fail closed on a malformed grant or deny entry
  }
  return tools.filter((t) => caps.includes(`mcp:${serverId}/${t.name}`));
}

/** A server is visible to a bot when it is hosted-or-external and its scope is `global` or the bot's id. */
export function serverVisible(scope: string, botId: string): boolean {
  return scope === "global" || scope === botId;
}

function mask(s: string, secrets: string[]): string {
  return secrets.reduce((acc, v) => (v ? acc.split(v).join("***") : acc), s);
}

async function runHttp(deps: HostedMcpDeps, serverId: string, spec: HttpToolSpec, input: Record<string, unknown>): Promise<CallToolResult> {
  const rendered = spec.urlTemplate.replace(/\{([A-Za-z0-9_]+)\}/g, (_, k: string) =>
    encodeURIComponent(input[k] == null ? "" : String(input[k])));
  let url: URL;
  try {
    url = new URL(rendered);
  } catch {
    return text("invalid url", true);
  }
  if (url.protocol !== "https:") return text("only https urls are allowed", true);
  if (url.username || url.password) return text("credentials in url are not allowed", true);
  const allowed = spec.allowedHosts.map((h) => h.toLowerCase());
  if (!allowed.includes(url.hostname.toLowerCase())) return text(`host ${url.hostname} is not allowed`, true);

  // Check every secret's scope before resolving any of them, and before any network call.
  const entries = Object.entries(spec.headers ?? {});
  for (const [, v] of entries) {
    const m = SECRET_HEADER.exec(v);
    if (!m) continue;
    const name = m[2]!.slice(SECRET_PREFIX.length);
    if (!(await deps.store.secretScopes.allowed(name, `mcp:${serverId}`))) {
      return text(`secret ${name} is not allowed for mcp:${serverId}`, true);
    }
  }
  const headers: Record<string, string> = {};
  const secrets: string[] = [];
  try {
    for (const [k, v] of entries) {
      const m = SECRET_HEADER.exec(v);
      if (m) {
        const value = resolveKnownSecret(m[2]!, deps.env, deps.secretCache);
        secrets.push(value);
        headers[k] = m[1] ? `${m[1]} ${value}` : value;
      } else if (/secret:/i.test(v)) {
        throw new Error(`header ${k} has a malformed secret reference`);
      } else headers[k] = v;
    }
  } catch (e) {
    return text(e instanceof Error ? e.message : "secret resolution failed", true);
  }

  const hasBody = spec.method === "POST" || spec.method === "PUT";
  if (hasBody && !Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) {
    headers["content-type"] = "application/json";
  }
  const doFetch = deps.fetch ?? fetch;
  try {
    const res = await doFetch(url.toString(), {
      method: spec.method,
      headers,
      body: hasBody ? JSON.stringify(input) : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      return text(`redirects are not followed (status ${res.status})`, true);
    }
    const body = mask(await res.text(), secrets);
    if (!res.ok) return text(`http ${res.status}: ${body}`, true);
    return text(body);
  } catch (e) {
    return text(mask(`fetch failed: ${e instanceof Error ? e.message : String(e)}`, secrets), true);
  }
}

export const MAX_SCRIPT_TIMEOUT_SEC = 120;

async function runScript(deps: HostedMcpDeps, spec: ScriptToolSpec, input: Record<string, unknown>): Promise<CallToolResult> {
  if (!Number.isInteger(spec.timeoutSec) || spec.timeoutSec <= 0) {
    return text("script timeoutSec must be a positive integer", true);
  }
  const timeoutSec = Math.min(spec.timeoutSec, MAX_SCRIPT_TIMEOUT_SEC);
  try {
    const r = await deps.sandbox.runEphemeral({
      image: deps.sandboxImage, cmd: ["node", "-e", spec.code], stdin: JSON.stringify(input), timeoutSec,
    });
    if (r.exitCode !== 0) return text(`script failed (exit ${r.exitCode}): ${r.stderr}`, true);
    return text(r.stdout);
  } catch (e) {
    return text(`script failed: ${e instanceof Error ? e.message : String(e)}`, true);
  }
}

async function buildServer(deps: HostedMcpDeps, botId: string, serverId: string): Promise<McpServer> {
  const server = new McpServer({ name: `deepbots-${serverId}`, version: "0.1.0" });
  for (const t of await allowedTools(deps.store, botId, serverId)) {
    const spec = t.spec as HttpToolSpec | ScriptToolSpec;
    const description = t.kind === "http" ? `HTTP ${(spec as HttpToolSpec).method} tool` : "Script tool";
    server.registerTool(
      t.name,
      { description, inputSchema: fromJsonSchema((spec.inputSchema ?? { type: "object" }) as JsonSchemaType) },
      async (args: unknown) => {
        const input = (args ?? {}) as Record<string, unknown>;
        // Re-check at call time: the grant may have been revoked since the listing.
        if (!(await allowedTools(deps.store, botId, serverId)).some((x) => x.name === t.name)) return text(`tool ${t.name} not found`, true);
        return t.kind === "http"
          ? runHttp(deps, serverId, spec as HttpToolSpec, input)
          : runScript(deps, spec as ScriptToolSpec, input);
      },
    );
  }
  return server;
}

/**
 * Route `ALL /mcp/:serverId`. The caller must serve this app on 127.0.0.1 only;
 * the Host header is also checked against localhost names (DNS rebinding guard).
 * Auth: bearer mcp token of an existing bot. Each request builds a fresh MCP
 * server holding only the tools the bot's effective capabilities allow.
 */
export function mountHostedMcp(app: Hono, deps: HostedMcpDeps): void {
  const handler = createMcpHandler(({ authInfo }) => {
    const { botId, serverId } = (authInfo?.extra ?? {}) as { botId?: string; serverId?: string };
    if (!botId || !serverId) return new McpServer({ name: "deepbots-empty", version: "0.1.0" });
    return buildServer(deps, botId, serverId);
  }, { responseMode: "json" });

  app.all("/mcp/:serverId", async (c) => {
    const bad = hostHeaderValidationResponse(c.req.raw, localhostAllowedHostnames());
    if (bad) return bad;
    const auth = c.req.header("authorization") ?? "";
    const m = /^Bearer\s+(\S+)$/i.exec(auth);
    const botId = m ? await deps.store.mcpTokens.botFor(m[1]!) : undefined;
    if (!botId || !(await deps.store.bots.get(botId))) return c.json({ error: "unauthorized" }, 401);
    const serverId = c.req.param("serverId");
    const server = MCP_SERVER_ID.test(serverId) ? await deps.store.mcpServers.get(serverId) : undefined;
    if (!server || server.kind !== "hosted" || !serverVisible(server.scope, botId)) {
      return c.json({ error: "not found" }, 404);
    }
    return handler.fetch(c.req.raw, {
      authInfo: { token: m![1]!, clientId: botId, scopes: [], extra: { botId, serverId } },
    });
  });
}
