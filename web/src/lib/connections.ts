import type { McpServerView } from "./types.ts";

export type ConnectionLabel = {
  badge: string;
  tone: "ok" | "warn" | "muted";
  action: "Conectar" | "Reconectar" | null;
};

/** Badge and button of an MCP server card. Only an OAuth server outside `connected` has an action. */
export function connectionLabel(v: McpServerView): ConnectionLabel {
  if (v.auth === "secret") return { badge: "Segredo", tone: "muted", action: null };
  if (v.auth === "none") return { badge: "Sem autenticação", tone: "muted", action: null };
  switch (v.status) {
    case "connected":
      return { badge: "Conectado", tone: "ok", action: null };
    case "expired":
      return { badge: "Login expirado", tone: "warn", action: "Reconectar" };
    case "error":
      return { badge: "Erro na conexão", tone: "warn", action: "Reconectar" };
    default:
      return { badge: "Precisa de login", tone: "warn", action: "Conectar" };
  }
}

/** An OAuth server the operator has to log in to (again). Feeds the rail badge. */
export function needsLogin(v: McpServerView): boolean {
  return connectionLabel(v).action !== null;
}

/**
 * The host the login tab will open, read from the URL itself so the operator sees where the
 * click really goes. Null for anything that is not an http(s) URL.
 */
export function loginHost(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.host : null;
  } catch {
    return null;
  }
}
