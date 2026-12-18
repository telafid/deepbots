import { connectionLabel } from "../lib/connections.ts";
import type { McpServerView } from "../lib/types.ts";
import { openLogin, startConnect, useStore } from "../store/store.ts";
import { Icon } from "./Icon.tsx";

export const TONE_PILL = { ok: "pill-active", warn: "pill-pending", muted: "" } as const;

/**
 * The login steps of one OAuth server: "Conectar" asks the API for the authorization URL, the
 * operator reads the host, and "Abrir login" opens it in a new tab. Shared by the chat card and
 * the "Conexões" view.
 */
export function ConnectActions({ server }: { server: McpServerView }) {
  const connect = useStore((s) => s.connect[server.id]);
  const error = useStore((s) => s.connectErrors[server.id]);
  const { action } = connectionLabel(server);
  // No action means connected or no OAuth: a leftover login step never shows under "Conectado".
  if (!action) return null;

  return (
    <>
      {error && <p className="form-error" role="alert">{error}</p>}
      {connect?.phase === "ready" ? (
        <div className="approval-actions">
          <span>Você vai entrar em <code>{connect.host}</code></span>
          <button type="button" className="btn btn-primary" onClick={() => openLogin(server.id)}>
            <Icon name="external" size={14} /> Abrir login
          </button>
        </div>
      ) : connect?.phase === "waiting" ? (
        <div className="approval-actions">
          <span className="muted">Aguardando login…</span>
          <button type="button" className="ghost-btn" onClick={() => void startConnect(server.id)}>
            <Icon name="refresh" size={14} /> Começar de novo
          </button>
        </div>
      ) : (
        <div className="approval-actions">
          <button type="button" className="btn btn-primary" disabled={connect?.phase === "starting"} onClick={() => void startConnect(server.id)}>
            <Icon name="plug" size={14} /> {connect?.phase === "starting" ? "Preparando…" : action}
          </button>
        </div>
      )}
    </>
  );
}

/** Shown in the chat under a `connect_mcp_server` result that asks for a login. Reads the live row, not the tool result. */
export function McpConnectCard({ serverId }: { serverId: string }) {
  const server = useStore((s) => s.mcpServers?.find((v) => v.id === serverId));
  const loaded = useStore((s) => s.mcpServers !== null);

  if (!server) {
    return (
      <section className="approval connect" aria-label={`Conexão com ${serverId}`}>
        <header className="approval-head">
          <Icon name="plug" size={14} />
          <span><code>{serverId}</code></span>
        </header>
        <p className="muted small">{loaded ? "Este servidor não existe mais." : "Carregando…"}</p>
      </section>
    );
  }

  const label = connectionLabel(server);
  return (
    <section className={`approval connect tone-${label.tone}`} aria-label={`Conexão com ${server.name}`}>
      <header className="approval-head">
        <Icon name="plug" size={14} />
        <span>
          {label.action ? "Entre na sua conta de" : "Servidor MCP"} <strong>{server.name}</strong>
          {server.host && <span className="muted"> · {server.host}</span>}
        </span>
        <span className={`pill ${TONE_PILL[label.tone]}`}>{label.badge}</span>
      </header>
      <ConnectActions server={server} />
    </section>
  );
}
