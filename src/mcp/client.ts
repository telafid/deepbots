import { MCPAdapter } from "@langchain/mcp-adapters";
import { ToolMessage } from "@langchain/core/messages";
import type { StructuredTool } from "@langchain/core/tools";
import {
  InsecureTokenEndpointError, OAuthError, auth, extractWWWAuthenticateParams, type AuthProvider,
} from "@modelcontextprotocol/client";
import type { Store } from "../store/port.ts";
import { parseCapability, type Capability } from "../policy/capabilities.ts";
import { resolveKnownSecret, type SecretCache } from "../policy/secret-cache.ts";
import { serverVisible } from "./hosted.ts";
import { guardedFetch } from "./oauth/fetch.ts";
import { oauthRedirectUrl } from "./oauth/login.ts";
import {
  IssuerChangedError, LoginRequiredError, RefreshFailedError, loginExpiredText, storeOAuthProvider,
} from "./oauth/provider.ts";

export type BotMcpTools = {
  tools: StructuredTool[];
  /** Adapter tool name (`<serverId>_<tool>`) -> capability (`mcp:<serverId>/<tool>`). */
  nameToCap: Map<string, Capability>;
  /** Servers cited by caps that were not connected, with the reason. */
  warnings: string[];
  close(): Promise<void>;
};

type Wanted = Map<string, Set<string>>; // serverId -> tool names ('*' = all)

/** The adapter's `beforeToolCall`: throws unless `<serverName>/<name>` is connected and granted. */
export function mcpCallGate(botId: string, connected: Set<string>, wanted: Wanted) {
  return ({ serverName, name }: { serverName: string; name: string }): void => {
    const set = wanted.get(serverName);
    if (!connected.has(serverName) || !set || !(set.has(name) || set.has("*"))) {
      throw new Error(`tool ${serverName}_${name} not granted to bot ${botId}`);
    }
  };
}

/** External MCP urls must be https; plain http is allowed only to 127.0.0.1 with `allowInsecureLoopback`. */
function externalUrlOk(raw: string, allowInsecureLoopback: boolean): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  return allowInsecureLoopback && u.protocol === "http:" && u.hostname === "127.0.0.1";
}

type BuildDeps = Parameters<typeof buildBotMcpTools>[0];

/** OAuth error codes at refresh that say "try again later", not "the grant is gone". */
const TRANSIENT_OAUTH_CODES = new Set(["temporarily_unavailable", "server_error", "too_many_requests"]);

/**
 * The runtime refresh in flight, per store and server. Every 401 of a server, from one run or from
 * several, awaits the same `auth()`: two refreshes racing on one refresh token would make the loser
 * see `invalid_grant` (and an AS with reuse detection may revoke the whole token family).
 */
const refreshes = new WeakMap<Store, Map<string, Promise<void>>>();

/** Sets a `connected` server `expired`, with its audit row in the same transaction. */
async function expireLogin(store: Store, serverId: string, botId: string): Promise<void> {
  await store.atomic.markOAuth(serverId, "expired", loginExpiredText(serverId), {
    kind: "mcp_oauth", tool: serverId, decision: "expired", actor: "bot", botId, runId: null, initiator: "manual",
  }, "connected");
}

/**
 * Turns any failure of a runtime `auth()` into one of the provider's errors, so none escapes raw
 * (that would end the run, or fail the whole build). The provider's own errors pass through. A
 * transient OAuth code or a non-OAuth error (network, a refused fetch) keeps the status. Any other
 * OAuth code, or an insecure token endpoint, is definitive: the server goes `expired`, unless a
 * login or another refresh wrote new tokens since `version` (then those may still be good).
 */
async function refreshFailure(store: Store, serverId: string, botId: string, version: number | undefined, err: unknown): Promise<Error> {
  if (err instanceof LoginRequiredError || err instanceof RefreshFailedError || err instanceof IssuerChangedError) return err;
  const definitive = err instanceof InsecureTokenEndpointError || (err instanceof OAuthError && !TRANSIENT_OAUTH_CODES.has(err.code));
  if (!definitive) return new RefreshFailedError(serverId);
  if ((await store.mcpOAuth.get(serverId))?.version !== version) return new RefreshFailedError(serverId);
  await expireLogin(store, serverId, botId);
  return new LoginRequiredError(serverId);
}

/**
 * The adapter's auth for a `connected` OAuth server, over the store-backed runtime provider, or
 * undefined when the server must be skipped (no key, not connected, tokens that do not unseal, or
 * an access token that ran out with no refresh token, which also sets `expired`). A plain
 * `AuthProvider`, not the `OAuthClientProvider` itself: the transport would run `auth()` on its own
 * unguarded fetch, and here every refresh goes through `guardedFetch` (https only, no redirect).
 */
async function oauthAuthProvider(deps: BuildDeps, serverId: string): Promise<AuthProvider | undefined> {
  const { store, botId } = deps;
  if (!deps.oauthKey) return undefined;
  const row = await store.mcpOAuth.get(serverId);
  if (row?.status !== "connected") return undefined;
  const provider = storeOAuthProvider({
    store, serverId, key: deps.oauthKey, redirectUrl: oauthRedirectUrl(deps.publicUrl), secretCache: deps.secretCache,
    mode: { kind: "runtime", botId }, scopes: row.scopes,
  });
  let tokens;
  try {
    tokens = await provider.tokens(); // unseals and remembers both tokens
  } catch {
    return undefined; // sealed under another key: only a new login fixes it
  }
  if (!tokens?.access_token) return undefined;
  if (!tokens.refresh_token && row.expiresAt !== null && row.expiresAt <= Date.now()) {
    await expireLogin(store, serverId, botId);
    return undefined;
  }
  const fetchFn = guardedFetch({ allowLoopbackHttp: !!deps.allowInsecureLoopback });
  const scopes = row.scopes && row.scopes.length > 0 ? row.scopes.join(" ") : undefined;
  return {
    // No ctx on purpose: a per-request bearer read must not move the provider's refresh bookkeeping.
    token: async () => (await provider.tokens())?.access_token,
    onUnauthorized: (ctx) => {
      let inFlight = refreshes.get(store);
      if (!inFlight) refreshes.set(store, (inFlight = new Map()));
      const running = inFlight.get(serverId);
      if (running) return running;
      const refresh = (async () => {
        const version = (await store.mcpOAuth.get(serverId))?.version;
        try {
          const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(ctx.response);
          const result = await auth(provider, { serverUrl: ctx.serverUrl, resourceMetadataUrl, scope: scopes ?? scope, fetchFn });
          if (result !== "AUTHORIZED") throw new LoginRequiredError(serverId);
        } catch (err) {
          throw await refreshFailure(store, serverId, botId, version, err);
        }
      })().finally(() => {
        if (inFlight.get(serverId) === refresh) inFlight.delete(serverId);
      });
      inFlight.set(serverId, refresh);
      return refresh;
    },
  };
}

/** The provider error behind a failed call (the adapter and the SDK wrap it in `cause`), if any. */
function oauthFailure(err: unknown): Error | undefined {
  let e = err;
  for (let depth = 0; e && depth < 8; depth++) {
    if (e instanceof LoginRequiredError || e instanceof RefreshFailedError || e instanceof IssuerChangedError) return e;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

type ToolFunc = (args: unknown, runManager: unknown, config?: { toolCall?: { id?: string; name?: string } }) => Promise<unknown>;

/**
 * Turns a login failure of an OAuth server into the tool's error result, with the provider's text
 * alone: the policy middleware writes it as the `tool_result` reason, and the run goes on. Thrown,
 * it would end the run. Other errors pass through unchanged.
 */
function surfaceOAuthFailures(t: StructuredTool): void {
  const tool = t as unknown as { func?: ToolFunc };
  const call = tool.func;
  if (typeof call !== "function") return;
  tool.func = async (args, runManager, config) => {
    try {
      return await call(args, runManager, config);
    } catch (err) {
      const failure = oauthFailure(err);
      const id = config?.toolCall?.id;
      if (!failure || !id) throw failure ?? err;
      // The adapter's own shape for an error result (`content_and_artifact`).
      return [new ToolMessage({ status: "error", content: failure.message, tool_call_id: id, name: config?.toolCall?.name ?? t.name }), []];
    }
  };
}

/**
 * One MCPAdapter holding only the servers cited by `caps`. Hosted servers are
 * reached at `mcpBaseUrl/mcp/<id>` with a fresh bot token; external servers at
 * their own url with the resolved `auth_secret_ref` as bearer, or, for `auth = oauth`, with the
 * stored OAuth tokens (refreshed as needed) and no header. Listed tools are
 * filtered to the granted names and `beforeToolCall` refuses anything else.
 * `caps` should be effective capabilities (wildcards already expanded); an
 * `mcp:<s>/*` left in them grants every tool that server lists.
 */
export async function buildBotMcpTools(deps: {
  store: Store;
  botId: string;
  caps: Capability[];
  mcpBaseUrl: string;
  env?: NodeJS.ProcessEnv;
  /** The process masking cache: each external server's bearer is remembered in it. */
  secretCache: SecretCache;
  /** `DEEPBOTS_OAUTH_KEY`. Null skips every OAuth server. */
  oauthKey: Buffer | null;
  /** `DEEPBOTS_PUBLIC_URL`: the runtime redirect URI must be the login's. */
  publicUrl: string;
  /** Tests only: let external servers use http://127.0.0.1. */
  allowInsecureLoopback?: boolean;
  /** Receives one line per skipped server. Defaults to console.warn. */
  warn?: (msg: string) => void;
}): Promise<BotMcpTools> {
  const { store, botId } = deps;
  const warnings: string[] = [];
  const warn = (m: string) => { warnings.push(m); (deps.warn ?? console.warn)(m); };
  const wanted: Wanted = new Map();
  for (const c of deps.caps) {
    const p = parseCapability(c);
    if (p.kind !== "mcp") continue;
    if (!wanted.has(p.serverId)) wanted.set(p.serverId, new Set());
    wanted.get(p.serverId)!.add(p.tool);
  }

  const servers: Record<string, { url: string; headers: Record<string, string>; authProvider?: AuthProvider }> = {};
  const oauthServers = new Set<string>();
  const issued: string[] = [];
  for (const serverId of wanted.keys()) {
    const s = await store.mcpServers.get(serverId);
    if (!s || !serverVisible(s.scope, botId)) continue;
    if (s.kind === "hosted") {
      const token = await store.mcpTokens.issue(botId);
      issued.push(token);
      servers[serverId] = { url: `${deps.mcpBaseUrl}/mcp/${serverId}`, headers: { Authorization: `Bearer ${token}` } };
    } else {
      if (!s.url || !externalUrlOk(s.url, !!deps.allowInsecureLoopback)) {
        warn(`mcp server ${serverId} skipped: url must be https`);
        continue;
      }
      if (s.auth === "oauth") {
        // The login is the consent: no secret ref and no header, whatever the row holds.
        const authProvider = await oauthAuthProvider(deps, serverId);
        if (!authProvider) {
          warn(`mcp server ${serverId} skipped: login required`);
          continue;
        }
        servers[serverId] = { url: s.url, headers: {}, authProvider };
        oauthServers.add(serverId);
        continue;
      }
      const headers: Record<string, string> = {};
      if (s.authSecretRef) {
        const name = s.authSecretRef.startsWith("secret:") ? s.authSecretRef.slice("secret:".length) : "";
        if (!name || !(await store.secretScopes.allowed(name, `mcp:${serverId}`))) {
          warn(`mcp server ${serverId} skipped: secret ${name || "?"} is not allowed for mcp:${serverId}`);
          continue;
        }
        headers.Authorization = `Bearer ${resolveKnownSecret(s.authSecretRef, deps.env, deps.secretCache)}`;
      }
      servers[serverId] = { url: s.url, headers };
    }
  }

  const revokeTokens = async () => { for (const t of issued) await store.mcpTokens.revoke(t); };
  const nameToCap = new Map<string, Capability>();
  const granted = (serverId: string, tool: string) => {
    const set = wanted.get(serverId);
    return !!set && (set.has(tool) || set.has("*"));
  };
  if (Object.keys(servers).length === 0) {
    await revokeTokens();
    return { tools: [], nameToCap, warnings, close: async () => {} };
  }

  const open = () => new MCPAdapter({
    servers,
    prefixToolNameWithServerName: true,
    beforeToolCall: mcpCallGate(botId, new Set(Object.keys(servers)), wanted),
  });

  // An OAuth server whose login fails while listing (the grant died, or the refresh hit a transient
  // error) is skipped like any other unusable server, and the others are listed again without it.
  // Any other listing error still fails the build.
  let adapter = open();
  let listed: StructuredTool[];
  for (;;) {
    try {
      listed = await adapter.listTools();
      break;
    } catch (e) {
      await adapter.close().catch(() => {});
      const failure = oauthFailure(e) as (Error & { serverId?: string }) | undefined;
      const failed = failure?.serverId;
      if (!failed || !oauthServers.has(failed)) {
        await revokeTokens();
        throw e;
      }
      warn(`mcp server ${failed} skipped: login required`);
      delete servers[failed];
      oauthServers.delete(failed);
      if (Object.keys(servers).length === 0) {
        await revokeTokens();
        return { tools: [], nameToCap, warnings, close: async () => {} };
      }
      adapter = open();
    }
  }

  // Map prefixed names back through known (serverId, tool) pairs; never parse names.
  const known = new Map<string, Capability>();
  for (const serverId of Object.keys(servers)) {
    const s = (await store.mcpServers.get(serverId))!;
    const names = s.kind === "hosted"
      ? (await store.mcpTools.list(serverId)).map((t) => t.name)
      : [...wanted.get(serverId)!].filter((t) => t !== "*");
    for (const n of names) if (granted(serverId, n)) known.set(`${serverId}_${n}`, `mcp:${serverId}/${n}`);
  }
  const tools: StructuredTool[] = [];
  for (const t of listed) {
    let cap = known.get(t.name);
    if (!cap) {
      // External server with a wildcard grant: match the server prefix exactly.
      const sid = Object.keys(servers).find((id) => t.name.startsWith(`${id}_`) && wanted.get(id)!.has("*"));
      if (sid) cap = `mcp:${sid}/${t.name.slice(sid.length + 1)}`;
    }
    if (!cap) continue;
    const p = parseCapability(cap);
    if (p.kind === "mcp" && oauthServers.has(p.serverId)) surfaceOAuthFailures(t);
    nameToCap.set(t.name, cap);
    tools.push(t);
  }

  return {
    tools,
    nameToCap,
    warnings,
    close: async () => {
      await adapter.close();
      await revokeTokens();
    },
  };
}

/** One tool an external server lists, for the architect. */
export type ListedMcpTool = { name: string; description: string };

const MAX_DESCRIPTION = 300;

/**
 * The tools an external server lists now, through the same connection a bot run uses (the
 * server's secret after the `secret_scopes` check, or its OAuth tokens). Read only: it grants
 * nothing. `botId` is the server's own bot for a bot-scoped server, else the caller (it only names
 * the audit row of an expired login). Throws with the skip reason when the server cannot be reached.
 */
export async function listExternalServerTools(
  deps: Omit<BuildDeps, "caps" | "warn"> & { serverId: string },
): Promise<ListedMcpTool[]> {
  const { serverId } = deps;
  const warnings: string[] = [];
  const built = await buildBotMcpTools({ ...deps, caps: [`mcp:${serverId}/*`], warn: (m) => warnings.push(m) });
  try {
    if (built.tools.length === 0 && warnings.length > 0) throw new Error(warnings.join("; "));
    return built.tools
      .map((t) => ({
        name: t.name.slice(serverId.length + 1),
        description: (t.description ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_DESCRIPTION),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    await built.close();
  }
}
