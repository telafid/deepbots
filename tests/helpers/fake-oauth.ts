import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";

export type FakeOAuth = {
  /** The authorization server URL, as the protected resource metadata names it (no trailing slash). */
  asUrl: string;
  /** The MCP endpoint, behind Bearer auth. */
  mcpUrl: string;
  /** Plays the operator's consent: GETs the authorization URL and reads `code` and `state` off the redirect. */
  approve(authorizationUrl: string): Promise<{ code: string; state: string }>;
  /** Every refresh token now answers `invalid_grant`. */
  revokeRefresh(): void;
  /** Every access token issued so far now answers 401. */
  expireAccess(): void;
  /** With a status, every `/token` request answers it with a non-OAuth body; `null` restores normal answers. */
  failToken(status: number | null): void;
  /** With a code, every `/token` request answers an OAuth JSON error `{ error: code }` with `status`; `null` restores normal answers. */
  tokenError(code: string | null, status?: number): void;
  /** How many refresh requests `/token` refused as `invalid_grant` (an unknown or replayed refresh token). */
  refreshRejections(): number;
  /** How many clients `/register` created. */
  registrations(): number;
  /** Every `Authorization` header the MCP endpoint received, in order (empty string when absent). */
  mcpAuthorizations(): string[];
  close(): Promise<void>;
};

async function listen(app: Hono): Promise<{ server: ServerType; url: string }> {
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((r) => server.once("listening", () => r()));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const token = (prefix: string) => `${prefix}-${randomBytes(12).toString("base64url")}`;

/**
 * An OAuth authorization server (RFC 8414 metadata, DCR, PKCE S256, refresh) and an MCP server
 * with one tool `ping` behind Bearer auth that publishes RFC 9728 metadata, each on its own
 * 127.0.0.1 port. `issuer` overrides the `issuer` the metadata announces, and
 * `authorizationEndpoint` the `authorization_endpoint`.
 */
export async function startFakeOAuth(
  opts: { dcr?: boolean; refreshToken?: boolean; issuer?: string; authorizationEndpoint?: string } = {},
): Promise<FakeOAuth> {
  const dcr = opts.dcr ?? true;
  const withRefresh = opts.refreshToken ?? true;
  const clients = new Map<string, { redirectUris: string[] }>();
  const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string }>();
  const access = new Set<string>();
  const refresh = new Set<string>();
  let tokenFailure: number | null = null;
  let tokenOAuthError: { code: string; status: number } | null = null;
  let rejectedRefreshes = 0;

  const as = new Hono();
  const asListening = await listen(as);
  const asUrl = asListening.url;

  as.get("/.well-known/oauth-authorization-server", (c) => c.json({
    issuer: opts.issuer ?? asUrl,
    authorization_endpoint: opts.authorizationEndpoint ?? `${asUrl}/authorize`,
    token_endpoint: `${asUrl}/token`,
    ...(dcr ? { registration_endpoint: `${asUrl}/register` } : {}),
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
  }));

  as.post("/register", async (c) => {
    if (!dcr) return c.json({ error: "not_found" }, 404);
    const body = await c.req.json() as { redirect_uris?: string[] };
    const clientId = token("client");
    clients.set(clientId, { redirectUris: body.redirect_uris ?? [] });
    return c.json({ ...body, client_id: clientId, client_id_issued_at: Math.floor(Date.now() / 1000) }, 201);
  });

  as.get("/authorize", (c) => {
    const q = c.req.query();
    const client = clients.get(q.client_id ?? "");
    if (!client || !q.redirect_uri || !client.redirectUris.includes(q.redirect_uri)) return c.text("bad client", 400);
    if (q.response_type !== "code" || q.code_challenge_method !== "S256" || !q.code_challenge) return c.text("bad request", 400);
    const code = token("code");
    codes.set(code, { clientId: q.client_id!, redirectUri: q.redirect_uri, challenge: q.code_challenge });
    const target = new URL(q.redirect_uri);
    target.searchParams.set("code", code);
    if (q.state) target.searchParams.set("state", q.state);
    return c.redirect(target.href, 302);
  });

  const issue = () => {
    const at = token("at");
    access.add(at);
    const out: Record<string, unknown> = { access_token: at, token_type: "Bearer", expires_in: 3600 };
    if (withRefresh) {
      const rt = token("rt");
      refresh.add(rt);
      out.refresh_token = rt;
    }
    return out;
  };

  as.post("/token", async (c) => {
    if (tokenFailure !== null) return c.text("upstream unavailable", tokenFailure as 500);
    if (tokenOAuthError) return c.json({ error: tokenOAuthError.code }, tokenOAuthError.status as 400);
    const p = new URLSearchParams(await c.req.text());
    if (p.get("grant_type") === "authorization_code") {
      const entry = codes.get(p.get("code") ?? "");
      codes.delete(p.get("code") ?? "");
      const verifier = p.get("code_verifier") ?? "";
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      if (!entry || entry.clientId !== p.get("client_id") || entry.redirectUri !== p.get("redirect_uri") || entry.challenge !== challenge) {
        return c.json({ error: "invalid_grant" }, 400);
      }
      return c.json(issue());
    }
    if (p.get("grant_type") === "refresh_token") {
      const rt = p.get("refresh_token") ?? "";
      if (!refresh.delete(rt)) {
        rejectedRefreshes += 1;
        return c.json({ error: "invalid_grant" }, 400);
      }
      return c.json(issue());
    }
    return c.json({ error: "unsupported_grant_type" }, 400);
  });

  const mcp = new Hono();
  const mcpListening = await listen(mcp);
  const mcpUrl = `${mcpListening.url}/mcp`;
  const prmUrl = `${mcpListening.url}/.well-known/oauth-protected-resource`;
  const prm = { resource: mcpUrl, authorization_servers: [asUrl], bearer_methods_supported: ["header"] };
  mcp.get("/.well-known/oauth-protected-resource", (c) => c.json(prm));
  mcp.get("/.well-known/oauth-protected-resource/mcp", (c) => c.json(prm));

  const seenAuth: string[] = [];
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "fake-oauth", version: "0.1.0" });
    server.registerTool("ping", { description: "Answers pong" }, async () => ({ content: [{ type: "text", text: "pong" }] }));
    return server;
  }, { responseMode: "json" });
  mcp.all("/mcp", async (c) => {
    seenAuth.push(c.req.header("authorization") ?? "");
    const m = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
    if (!m || !access.has(m[1]!)) {
      return c.json({ error: "invalid_token" }, 401, { "WWW-Authenticate": `Bearer resource_metadata="${prmUrl}"` });
    }
    return handler.fetch(c.req.raw, { authInfo: { token: m[1]!, clientId: "fake", scopes: [] } });
  });

  return {
    asUrl,
    mcpUrl,
    async approve(authorizationUrl) {
      const res = await fetch(authorizationUrl, { redirect: "manual" });
      const location = res.headers.get("location");
      if (res.status !== 302 || !location) throw new Error(`authorize answered ${res.status}: ${await res.text()}`);
      const back = new URL(location);
      return { code: back.searchParams.get("code") ?? "", state: back.searchParams.get("state") ?? "" };
    },
    revokeRefresh: () => refresh.clear(),
    expireAccess: () => access.clear(),
    failToken: (status) => { tokenFailure = status; },
    tokenError: (code, status = 400) => { tokenOAuthError = code === null ? null : { code, status }; },
    refreshRejections: () => rejectedRefreshes,
    registrations: () => clients.size,
    mcpAuthorizations: () => [...seenAuth],
    async close() {
      for (const s of [asListening.server, mcpListening.server]) await new Promise<void>((r) => s.close(() => r()));
    },
  };
}
