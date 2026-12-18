import { ConnectActions, TONE_PILL } from "../components/McpConnectCard.tsx";
import { Icon } from "../components/Icon.tsx";
import { connectionLabel } from "../lib/connections.ts";
import { formatStamp } from "../lib/format.ts";
import type { McpServerView } from "../lib/types.ts";
import { selectAgent, useStore } from "../store/store.ts";
import { ViewFrame } from "./ViewFrame.tsx";

function ServerCard({ server }: { server: McpServerView }) {
  const label = connectionLabel(server);
  const agents = useStore((s) => s.agents);
  const nameOf = (id: string) => agents.find((a) => a.id === id)?.name ?? id;

  return (
    <article className="item">
      <header className="item-head">
        <div className="item-title">
          <h3>{server.name}</h3>
          <p className="muted small">
            {server.host ?? "hospedado"}
            {server.toolCount !== null && <> · {server.toolCount} {server.toolCount === 1 ? "tool" : "tools"}</>}
            {server.secretName && <> · <code>{server.secretName}</code></>}
            {server.status === "connected" && server.connectedAt && <> · conectado {formatStamp(server.connectedAt)}</>}
          </p>
        </div>
        <span className={`pill ${TONE_PILL[label.tone]}`}>{label.badge}</span>
      </header>
      {server.bots.length > 0 ? (
        <ul className="chips">
          {server.bots.map((b) => (
            <li key={b}>
              <button type="button" className="link-btn" onClick={() => selectAgent(b)}>{nameOf(b)}</button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">Nenhum bot usa este servidor.</p>
      )}
      <ConnectActions server={server} />
    </article>
  );
}

export function ConnectionsView() {
  const servers = useStore((s) => s.mcpServers);

  return (
    <ViewFrame
      title="Conexões"
      sub="Servidores MCP que os bots podem usar. O arquiteto cria e muda cada um; aqui você vê o estado e refaz o login."
    >
      {servers === null ? (
        <p className="muted">Carregando…</p>
      ) : servers.length === 0 ? (
        <div className="empty">
          <Icon name="plug" size={20} />
          <p>Nenhum servidor MCP ainda. Peça ao arquiteto para conectar um.</p>
        </div>
      ) : (
        <div className="stack">{servers.map((v) => <ServerCard key={v.id} server={v} />)}</div>
      )}
    </ViewFrame>
  );
}
