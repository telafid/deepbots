import { auth } from "@modelcontextprotocol/client";
import { maskSecrets } from "../../policy/mask.ts";
import type { SecretCache } from "../../policy/secret-cache.ts";
import type { AuditDraft, Store } from "../../store/port.ts";
import { guardedFetch } from "./fetch.ts";
import { storeOAuthProvider } from "./provider.ts";
import { seal, unseal } from "./seal.ts";

export type OAuthLoginDeps = {
  store: Store;
  /** `DEEPBOTS_OAUTH_KEY`; null refuses every login. */
  key: Buffer | null;
  /** `DEEPBOTS_PUBLIC_URL`, no trailing slash. The redirect URI is `<publicUrl>/oauth/callback`. */
  publicUrl: string;
  secretCache: SecretCache;
  /** Tests only: plain http to a loopback host for discovery, registration, tokens and the authorization URL. */
  allowLoopbackHttp: boolean;
  now?: () => number;
};

/** A `start` the operator API answers with `status` and this (operator-facing) message. */
export class OAuthStartError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
    this.name = "OAuthStartError";
  }
}

export const NO_KEY_TEXT = "login OAuth indisponível: defina DEEPBOTS_OAUTH_KEY no .env";
export const NO_DCR_TEXT = "o servidor de autorização não aceita registro dinâmico de cliente";
const LAST_ERROR_MAX = 200;
/** 32 random bytes in base64url. */
const STATE_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The redirect URI of every login and every runtime provider: they must match byte for byte. */
export const oauthRedirectUrl = (publicUrl: string): string => `${publicUrl}/oauth/callback`;
const redirectUrl = (d: OAuthLoginDeps) => oauthRedirectUrl(d.publicUrl);

const draft = (serverId: string, decision: string, reason?: string): AuditDraft => ({
  kind: "mcp_oauth", tool: serverId, decision, actor: "operator", botId: null, runId: null, initiator: "manual",
  ...(reason === undefined ? {} : { reason }),
});

/** Masked with every known secret (plus `extra`), then cut. Masking first: a cut never splits a secret. */
function shortMasked(d: OAuthLoginDeps, text: string, extra: string[] = []): string {
  return (maskSecrets(text, [...d.secretCache.list(), ...extra.filter(Boolean)]) as string).slice(0, LAST_ERROR_MAX);
}

/** Sets `error` with a `failed` row. Never throws: it runs on paths that are already failing. */
async function fail(d: OAuthLoginDeps, serverId: string, text: string): Promise<void> {
  try {
    await d.store.atomic.markOAuth(serverId, "error", text, draft(serverId, "failed", text));
  } catch { /* the database may be why the login failed; nothing more to record */ }
}

function authorizationUrlOk(url: URL, allowLoopbackHttp: boolean): boolean {
  if (url.protocol === "https:") return true;
  return allowLoopbackHttp && url.protocol === "http:" && LOOPBACK.has(url.hostname);
}

/**
 * Operator login, first leg. Checks the server, writes `started`, then runs the SDK `auth()` in
 * login mode (discovery, registration if needed, PKCE) and keeps the `state` with the sealed
 * `code_verifier` in `mcp_oauth_pending`. Returns the authorization URL for the operator to open.
 * Refusals before `started` write nothing; failures after it set `error` with a `failed` row.
 */
export async function startOAuthLogin(d: OAuthLoginDeps, serverId: string): Promise<{ authorizationUrl: string; authorizationHost: string }> {
  const server = await d.store.mcpServers.get(serverId);
  if (!server) throw new OAuthStartError("servidor MCP não encontrado", 404);
  if (server.kind !== "external" || server.auth !== "oauth" || !server.url) {
    throw new OAuthStartError("o servidor MCP não usa login OAuth", 400);
  }
  if (!d.key) throw new OAuthStartError(NO_KEY_TEXT, 409);
  const key = d.key;
  const oauth = await d.store.mcpOAuth.get(serverId);
  if (!oauth) throw new OAuthStartError("o servidor MCP não tem estado OAuth", 409);

  await d.store.audit.append({ ts: new Date().toISOString(), ...draft(serverId, "started") });

  const provider = storeOAuthProvider({
    store: d.store, serverId, key, redirectUrl: redirectUrl(d), secretCache: d.secretCache, mode: { kind: "login" }, scopes: oauth.scopes,
  });
  let message: string;
  try {
    // A new login rediscovers, so it picks up a changed authorization server.
    await provider.invalidateCredentials?.("discovery");
    const result = await auth(provider, {
      serverUrl: server.url,
      ...(oauth.scopes && oauth.scopes.length > 0 ? { scope: oauth.scopes.join(" ") } : {}),
      fetchFn: guardedFetch({ allowLoopbackHttp: d.allowLoopbackHttp }),
    });
    const url = provider.authorizationUrl();
    if (result !== "REDIRECT" || !url) {
      message = "o servidor de autorização não pediu login";
    } else if (!authorizationUrlOk(url, d.allowLoopbackHttp)) {
      message = `a URL de login de ${url.host} não é https`;
    } else {
      await d.store.mcpOAuth.putPending({
        state: await provider.state(), serverId, codeVerifier: seal(key, await provider.codeVerifier()), createdAt: (d.now ?? Date.now)(),
      });
      return { authorizationUrl: url.href, authorizationHost: url.host };
    }
  } catch (err) {
    const raw = (err as Error)?.message ?? String(err);
    // The SDK throws a plain Error for this case.
    message = /does not support dynamic client registration/i.test(raw) ? NO_DCR_TEXT : raw;
  }
  const text = shortMasked(d, message);
  await fail(d, serverId, text);
  throw new OAuthStartError(text, 409);
}

/**
 * Operator login, callback leg. True when the server is now `connected`. Never throws, and never
 * writes anything for a `state` it cannot consume (unknown, expired, reused, malformed, replaced by
 * a newer start, or a deleted server's). Once the state is consumed, any failure sets `error` with a
 * `failed` row.
 */
export async function finishOAuthLogin(
  d: OAuthLoginDeps, q: { state?: string; code?: string; error?: string; iss?: string },
): Promise<boolean> {
  try {
    if (!d.key || typeof q.state !== "string" || !STATE_FORMAT.test(q.state)) return false;
    const key = d.key;
    const pending = await d.store.atomic.consumeOAuthState(q.state, (d.now ?? Date.now)());
    if (!pending) return false;
    const { serverId } = pending;
    const server = await d.store.mcpServers.get(serverId);
    const oauth = await d.store.mcpOAuth.get(serverId);
    if (!server?.url || server.auth !== "oauth" || !oauth) return false;

    if (q.error !== undefined) {
      await fail(d, serverId, shortMasked(d, `o servidor de autorização recusou o login: ${q.error}`));
      return false;
    }
    if (!q.code) {
      await fail(d, serverId, "o retorno do login veio sem code");
      return false;
    }
    const code = q.code;

    await d.store.audit.append({ ts: new Date().toISOString(), ...draft(serverId, "exchange") });
    try {
      const provider = storeOAuthProvider({
        store: d.store, serverId, key, redirectUrl: redirectUrl(d), secretCache: d.secretCache, mode: { kind: "login" }, scopes: oauth.scopes,
      });
      await provider.saveCodeVerifier(unseal(key, pending.codeVerifier));
      const result = await auth(provider, {
        serverUrl: server.url,
        authorizationCode: code,
        ...(q.iss === undefined ? {} : { iss: q.iss }),
        ...(oauth.scopes && oauth.scopes.length > 0 ? { scope: oauth.scopes.join(" ") } : {}),
        fetchFn: guardedFetch({ allowLoopbackHttp: d.allowLoopbackHttp }),
      });
      const tokens = provider.bufferedTokens();
      if (result !== "AUTHORIZED" || !tokens) {
        await fail(d, serverId, "a troca do code não devolveu tokens");
        return false;
      }
      await d.store.atomic.finishOAuthLogin(serverId, tokens.sealed, tokens.expiresAt, draft(serverId, "connected"));
      return true;
    } catch (err) {
      await fail(d, serverId, shortMasked(d, (err as Error)?.message ?? String(err), [code]));
      return false;
    }
  } catch {
    return false;
  }
}
