import type { Hono } from "hono";
import { finishOAuthLogin, type OAuthLoginDeps } from "../mcp/oauth/login.ts";
import type { Store } from "../store/port.ts";
import type { McpAuth, McpOAuthStatus } from "../store/types.ts";

/** One server on the "Conexões" screen. Never carries a token, client info or code verifier. */
export type McpServerView = {
  id: string; name: string; kind: "hosted" | "external"; scope: string; host: string | null; auth: McpAuth;
  /** The secret's name for `auth: "secret"`, never its value. */
  secretName: string | null;
  status: McpOAuthStatus | null; connectedAt: string | null; expiresAt: number | null;
  /** Hosted servers only. */
  toolCount: number | null;
  /** Bots whose grant holds a capability `mcp:<id>/...`. */
  bots: string[];
};

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/** Every MCP server, with its OAuth state and the bots granted one of its tools. Fields are picked, never spread. */
export async function listMcpServers(store: Store): Promise<McpServerView[]> {
  const servers = await store.mcpServers.list();
  const oauth = new Map((await store.mcpOAuth.list()).map((o) => [o.serverId, o]));
  const grants = await Promise.all((await store.bots.list()).map(async (b) => ({ id: b.id, caps: await store.grants.list(b.id) })));
  return Promise.all(servers.map(async (s): Promise<McpServerView> => {
    const o = oauth.get(s.id);
    const prefix = `mcp:${s.id}/`;
    return {
      id: s.id, name: s.name, kind: s.kind, scope: s.scope, host: hostOf(s.url), auth: s.auth,
      secretName: s.authSecretRef ? s.authSecretRef.replace(/^secret:/, "") : null,
      status: o?.status ?? null, connectedAt: o?.connectedAt ?? null, expiresAt: o?.expiresAt ?? null,
      toolCount: s.kind === "hosted" ? (await store.mcpTools.list(s.id)).length : null,
      bots: grants.filter((g) => g.caps.some((c) => c.startsWith(prefix))).map((g) => g.id),
    };
  }));
}

const CSP = "default-src 'none'; script-src 'unsafe-inline'";

const page = (text: string, script: string) => `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>deepbots</title></head>
<body><p>${text}</p>${script}</body></html>
`;
/** Static pages: neither one shows a URL parameter. */
const SUCCESS_PAGE = page("Conectado. Pode fechar esta aba e voltar para a conversa.", "<script>window.close()</script>");
const FAILURE_PAGE = page("Não foi possível conectar. Volte para a conversa e tente de novo.", "");

/**
 * `GET /oauth/callback`: the authorization server sends the operator's browser back here. Outside
 * `/api/*`, so no operator token: the one-time `state` is the only credential.
 */
export function mountOAuthRoutes(app: Hono, d: OAuthLoginDeps): void {
  app.get("/oauth/callback", async (c) => {
    const q = c.req.query();
    const ok = await finishOAuthLogin(d, { state: q.state, code: q.code, error: q.error, iss: q.iss });
    c.header("Content-Security-Policy", CSP);
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    return c.html(ok ? SUCCESS_PAGE : FAILURE_PAGE, ok ? 200 : 400);
  });
}
