import { describe, expect, it } from "vitest";
import { connectionLabel, needsLogin } from "./connections.ts";
import type { McpServerView } from "./types.ts";

const server = (p: Partial<McpServerView>): McpServerView => ({
  id: "s1", name: "Linear", kind: "external", scope: "global", host: "mcp.linear.app", auth: "oauth",
  secretName: null, status: "login_required", connectedAt: null, expiresAt: null, toolCount: null, bots: [], ...p,
});

describe("connectionLabel", () => {
  it("maps each OAuth state to its badge and action", () => {
    expect(connectionLabel(server({ status: "login_required" }))).toEqual({ badge: "Precisa de login", tone: "warn", action: "Conectar" });
    expect(connectionLabel(server({ status: "expired" }))).toEqual({ badge: "Login expirado", tone: "warn", action: "Reconectar" });
    expect(connectionLabel(server({ status: "error" }))).toEqual({ badge: "Erro na conexão", tone: "warn", action: "Reconectar" });
    expect(connectionLabel(server({ status: "connected" }))).toEqual({ badge: "Conectado", tone: "ok", action: null });
  });

  it("gives servers without OAuth no action", () => {
    expect(connectionLabel(server({ auth: "secret", status: null, secretName: "TOKEN" }))).toEqual({ badge: "Segredo", tone: "muted", action: null });
    expect(connectionLabel(server({ auth: "none", status: null }))).toEqual({ badge: "Sem autenticação", tone: "muted", action: null });
  });
});

describe("needsLogin", () => {
  it("counts OAuth servers that are not connected", () => {
    expect(needsLogin(server({ status: "login_required" }))).toBe(true);
    expect(needsLogin(server({ status: "expired" }))).toBe(true);
    expect(needsLogin(server({ status: "error" }))).toBe(true);
    expect(needsLogin(server({ status: "connected" }))).toBe(false);
    expect(needsLogin(server({ auth: "secret", status: null }))).toBe(false);
  });
});
