import { randomBytes } from "node:crypto";
import type {
  OAuthClientMetadata, OAuthClientProvider, OAuthDiscoveryState, SdkLogger, StoredOAuthClientInformation, StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import type { AuditDraft, Store } from "../../store/port.ts";
import type { SecretCache } from "../../policy/secret-cache.ts";
import { maskSecrets } from "../../policy/mask.ts";
import { seal, unseal } from "./seal.ts";

/** The text a tool call fails with when a server's login ran out mid-run. Also the row's `lastError`. */
export function loginExpiredText(serverId: string): string {
  return `login expirado em ${serverId}: peça ao operador para reconectar`;
}

/** The text a tool call fails with when a refresh failed for a reason other than a dead grant. */
export function refreshFailedText(serverId: string): string {
  return `falha temporária ao renovar o login em ${serverId}; tente de novo`;
}

/** The `lastError` of a server whose authorization server announced a different issuer at runtime. */
export function issuerChangedText(serverId: string): string {
  return `o servidor de autorização de ${serverId} mudou: peça ao operador para conectar de novo`;
}

/** A runtime provider needs an interactive login. The message is `loginExpiredText(serverId)`. */
export class LoginRequiredError extends Error {
  constructor(readonly serverId: string) {
    super(loginExpiredText(serverId));
    this.name = "LoginRequiredError";
  }
}

/**
 * A runtime refresh failed for a transient reason (network, a refused fetch, a 5xx): the server
 * keeps its status. The message is `refreshFailedText(serverId)`.
 */
export class RefreshFailedError extends Error {
  constructor(readonly serverId: string) {
    super(refreshFailedText(serverId));
    this.name = "RefreshFailedError";
  }
}

/** Discovery at runtime named an issuer other than the one pinned by the last login. */
export class IssuerChangedError extends Error {
  constructor(readonly serverId: string) {
    super(issuerChangedText(serverId));
    this.name = "IssuerChangedError";
  }
}

export type ProviderMode =
  | { kind: "login" } // tokens are buffered, never written by saveTokens
  | { kind: "runtime"; botId: string };

export type StoreOAuthProvider = OAuthClientProvider & {
  /** Login mode: the sealed token JSON the exchange produced, for `atomic.finishOAuthLogin`. */
  bufferedTokens(): { sealed: string; expiresAt: number | null } | undefined;
  /** Login mode: the URL `redirectToAuthorization` received. */
  authorizationUrl(): URL | undefined;
  /** 32 random bytes in base64url, fixed for the life of this provider. */
  state(): string;
};

/** The issuer a discovery state names: the metadata's `issuer`, else the server URL (as the SDK reads it). */
function issuerOf(d: OAuthDiscoveryState | undefined): string | undefined {
  return d?.authorizationServerMetadata?.issuer ?? d?.authorizationServerUrl;
}

/** The SDK's comparison: equal up to one trailing slash. */
function sameIssuer(a: string, b: string): boolean {
  const trim = (s: string) => (s.endsWith("/") ? s.slice(0, -1) : s);
  return trim(a) === trim(b);
}

/**
 * An `OAuthClientProvider` over `store.mcpOAuth` for one external server. Client info and tokens
 * are kept sealed, as the SDK hands them over (with its `issuer` stamp). Every token and client
 * secret it reads or writes goes into `secretCache` first.
 *
 * - `login` mode runs the operator's login: it never reads the stored tokens (so a reconnect never
 *   turns into a refresh), buffers the new ones for `bufferedTokens()`, keeps the authorization URL
 *   instead of redirecting, may register a client, and accepts a new issuer (dropping the client
 *   registered with the old one).
 * - `runtime` mode serves a bot run: it reads and refreshes the stored tokens, never registers a
 *   client, refuses a new issuer, and turns any need for a login into `expired` plus
 *   `LoginRequiredError`.
 *
 * `invalidateCredentials("discovery")` makes this instance ignore the stored discovery, so the
 * next `auth()` rediscovers (a login that should pick up a new authorization server).
 */
export function storeOAuthProvider(deps: {
  store: Store; serverId: string; key: Buffer; redirectUrl: string;
  secretCache: SecretCache; mode: ProviderMode; scopes: string[] | null;
}): StoreOAuthProvider {
  const { store, serverId, key, redirectUrl, secretCache, mode, scopes } = deps;
  const runtime = mode.kind === "runtime";
  const stateValue = randomBytes(32).toString("base64url");
  let authUrl: URL | undefined;
  let buffered: { sealed: string; expiresAt: number | null; tokens: StoredOAuthTokens } | undefined;
  let verifier: string | undefined;
  /**
   * The `version` behind the tokens the SDK last read before a refresh (a `tokens(ctx)` call), for
   * the compare-and-set in `saveTokens` and the race check in `invalidateCredentials`. A save never
   * moves it: a refresh that started on this version and then hit `invalid_grant` must still see
   * that someone (maybe this same instance) wrote newer tokens meanwhile.
   */
  let readVersion: number | undefined;
  /** Whether the tokens of that read carried a refresh token. Without one, a redirect means a login. */
  let readRefreshable = false;
  let hideTokens = false;
  let hideClient = false;
  let hideDiscovery = false;

  const remember = (...values: (string | undefined)[]) => {
    for (const v of values) if (v) secretCache.remember(v);
  };
  const rememberTokens = (t: StoredOAuthTokens) => remember(t.access_token, t.refresh_token);
  const row = () => store.mcpOAuth.get(serverId);

  const expire = async (): Promise<never> => {
    const audit: AuditDraft = {
      kind: "mcp_oauth", tool: serverId, decision: "expired", actor: "bot",
      botId: runtime ? mode.botId : null, runId: null, initiator: "manual",
    };
    await store.atomic.markOAuth(serverId, "expired", loginExpiredText(serverId), audit, "connected");
    throw new LoginRequiredError(serverId);
  };

  const sdkLogger: SdkLogger = {
    // The SDK puts raw token-endpoint bodies in its warnings: mask before they reach the console.
    warn: (...args: unknown[]) => console.warn(...(maskSecrets(args.map(String), secretCache.list()) as string[])),
  };

  const provider: StoreOAuthProvider = {
    sdkLogger,

    get redirectUrl() {
      // Defined in runtime mode too: without it the SDK takes the non-interactive token path.
      return redirectUrl;
    },

    get clientMetadata(): OAuthClientMetadata {
      return {
        client_name: "deepbots",
        redirect_uris: [redirectUrl],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        // A public client. If the registration answer carries a secret, the SDK uses it.
        token_endpoint_auth_method: "none",
        ...(scopes && scopes.length > 0 ? { scope: scopes.join(" ") } : {}),
      };
    },

    state: () => stateValue,

    async clientInformation() {
      const r = hideClient ? undefined : await row();
      // A client registered for another redirect URI is useless: the next login registers again.
      const info = r?.clientInfo && r.redirectUri === redirectUrl
        ? JSON.parse(unseal(key, r.clientInfo)) as StoredOAuthClientInformation | null
        : null;
      if (!info) return runtime ? expire() : undefined;
      remember(info.client_secret);
      return info;
    },

    async saveClientInformation(info) {
      remember(info.client_secret);
      await store.mcpOAuth.saveClient(serverId, seal(key, JSON.stringify(info)), redirectUrl);
      hideClient = false;
    },

    async tokens(ctx) {
      if (!runtime) {
        if (buffered) rememberTokens(buffered.tokens);
        return buffered?.tokens;
      }
      if (hideTokens) return undefined;
      const r = await row();
      const t = r?.tokens ? JSON.parse(unseal(key, r.tokens)) as StoredOAuthTokens : undefined;
      // With `ctx` the read comes from `auth()`, right before it may refresh; the transport's
      // per-request bearer read has no `ctx` and must not move the race bookkeeping.
      if (ctx) {
        readVersion = r?.version;
        readRefreshable = Boolean(t?.refresh_token);
      }
      if (t) rememberTokens(t);
      return t;
    },

    async saveTokens(t) {
      rememberTokens(t);
      const sealed = seal(key, JSON.stringify(t));
      const expiresAt = typeof t.expires_in === "number" ? Date.now() + t.expires_in * 1000 : null;
      if (!runtime) {
        buffered = { sealed, expiresAt, tokens: t };
        return;
      }
      const version = readVersion ?? (await row())?.version ?? 0;
      if (await store.mcpOAuth.saveTokens(serverId, sealed, expiresAt, version)) {
        hideTokens = false;
        return;
      }
      // Lost the race to another refresh: its tokens are the live ones, and `tokens()` reads them.
      const r = await row();
      if (r?.tokens) rememberTokens(JSON.parse(unseal(key, r.tokens)) as StoredOAuthTokens);
    },

    async redirectToAuthorization(url) {
      if (runtime) {
        // The SDK also lands here when a refresh failed for a transient reason (it logs and falls
        // back to a new authorization). Expire only when the grant is really gone: the SDK
        // invalidated the tokens after `invalid_grant`, or there was no refresh token to use.
        if (hideTokens || !readRefreshable) await expire();
        throw new RefreshFailedError(serverId);
      }
      authUrl = url;
    },

    saveCodeVerifier(v) {
      verifier = v;
    },

    codeVerifier() {
      if (!verifier) throw new Error(`no code verifier for the login of ${serverId}`);
      return verifier;
    },

    async discoveryState() {
      if (hideDiscovery) return undefined;
      const d = (await row())?.discovery;
      return d ? JSON.parse(d) as OAuthDiscoveryState : undefined;
    },

    async saveDiscoveryState(state) {
      const r = await row();
      const pinned = issuerOf(r?.discovery ? JSON.parse(r.discovery) as OAuthDiscoveryState : undefined);
      const next = issuerOf(state);
      const changed = pinned !== undefined && (next === undefined || !sameIssuer(pinned, next));
      if (changed && runtime) {
        await store.atomic.markOAuth(serverId, "error", issuerChangedText(serverId), {
          kind: "mcp_oauth", tool: serverId, decision: "failed", actor: "bot", botId: null, runId: null, initiator: "manual",
        });
        throw new IssuerChangedError(serverId);
      }
      if (changed) {
        // The old client belongs to the old issuer. `saveClient` takes no null: store a sealed `null`.
        hideClient = true;
        if (r?.clientInfo) await store.mcpOAuth.saveClient(serverId, seal(key, "null"), r.redirectUri ?? redirectUrl);
      }
      await store.mcpOAuth.saveDiscovery(serverId, JSON.stringify(state));
      hideDiscovery = false;
    },

    async invalidateCredentials(scope) {
      if (scope === "all" || scope === "client") hideClient = true;
      if (scope === "all" || scope === "verifier") verifier = undefined;
      if (scope === "all" || scope === "discovery") hideDiscovery = true;
      if (scope === "all" || scope === "tokens") {
        if (!runtime) buffered = undefined;
        // Another run may have refreshed since this one read: then its tokens are still good.
        else if ((await row())?.version === readVersion) hideTokens = true;
      }
    },

    bufferedTokens: () => (buffered ? { sealed: buffered.sealed, expiresAt: buffered.expiresAt } : undefined),
    authorizationUrl: () => authUrl,
  };
  return provider;
}
