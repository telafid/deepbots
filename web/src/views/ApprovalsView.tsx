import { ApprovalCard } from "../components/ApprovalCard.tsx";
import { Avatar } from "../components/Avatar.tsx";
import { formatStamp } from "../lib/format.ts";
import { selectAgent, useStore } from "../store/store.ts";
import { ViewFrame } from "./ViewFrame.tsx";

export function ApprovalsView() {
  const approvals = useStore((s) => s.approvals);
  const agents = useStore((s) => s.agents);
  const nameOf = (id: string) => agents.find((a) => a.id === id)?.name ?? id;

  return (
    <ViewFrame title="Aprovações" sub="Ações que a política pausou até alguém decidir. Nada roda sem a sua decisão.">
      {approvals.length === 0 ? (
        <div className="empty">
          <h2>Nada esperando por você</h2>
          <p>Quando um bot pedir uma ação marcada com <code>approval:</code>, ela aparece aqui e na conversa do bot.</p>
        </div>
      ) : (
        <div className="stack">
          {approvals.map((a) => (
            <article key={a.id} className="item">
              <header className="item-head">
                <button type="button" className="item-who" onClick={() => selectAgent(a.botId)} aria-label={`Abrir ${nameOf(a.botId)}`}>
                  <Avatar id={a.botId} size={32} />
                </button>
                <div className="item-title">
                  <h3>{nameOf(a.botId)}</h3>
                  <p className="muted small">pediu {formatStamp(a.createdAt)}</p>
                </div>
              </header>
              <ApprovalCard approvalId={a.id} tool={a.tool} args={a.args} />
            </article>
          ))}
        </div>
      )}
    </ViewFrame>
  );
}
