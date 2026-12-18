import { useState } from "react";
import type { Turn } from "../lib/conversation.ts";
import { formatHm, formatStamp, preview } from "../lib/format.ts";
import { useStore } from "../store/store.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { Icon } from "./Icon.tsx";
import { Markdown } from "./Markdown.tsx";
import { McpConnectCard } from "./McpConnectCard.tsx";
import { RunSummary } from "./RunSummary.tsx";
import { Thinking } from "./Thinking.tsx";

const INITIATOR_TEXT: Record<string, string> = {
  scheduled: "Execução de automação",
  architect: "Execução pedida pelo arquiteto",
};

const DECISION_TEXT: Record<string, string> = {
  approve: "aprovou", reject: "recusou", expired: "expirou",
};

export function OperatorMessage({ text, ts }: { text?: string; ts: string }) {
  return (
    <div className="msg-op">
      <div className="bubble" title={formatStamp(ts)}>
        {text ?? <span className="muted">(mensagem não registrada)</span>}
      </div>
    </div>
  );
}

/** A centered line for what happened around the conversation, like a run started by an automation. */
function SystemLine({ turn }: { turn: Turn }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="sysline">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} disabled={!turn.message}>
        <Icon name={turn.initiator === "scheduled" ? "bolt" : "chat"} size={14} />
        <span>{INITIATOR_TEXT[turn.initiator] ?? "Execução automática"}</span>
        <time dateTime={turn.startedAt}>{formatHm(turn.startedAt)}</time>
        {turn.message && <Icon name="chevronDown" size={14} className={open ? "chev is-up" : "chev"} />}
      </button>
      {open && turn.message && <p className="sysline-quote">{preview(turn.message, 600)}</p>}
    </div>
  );
}

export function TurnView({ turn, agentId, onRetry }: { turn: Turn; agentId: string; onRetry?: (message: string) => void }) {
  const approval = useStore((s) => (turn.approvalId ? s.approvals.find((a) => a.id === turn.approvalId) : undefined));
  const oauthServers = [...new Set(turn.tools.flatMap((t) => (t.oauthServerId ? [t.oauthServerId] : [])))];
  const connectCards = oauthServers.map((id) => <McpConnectCard key={id} serverId={id} />);

  return (
    <article className="turn">
      {turn.initiator === "manual" ? <OperatorMessage text={turn.message} ts={turn.startedAt} /> : <SystemLine turn={turn} />}

      {turn.decisions.map((d, i) => (
        <div key={i} className="sysline">
          <span className="sysline-static">
            <Icon name="shield" size={14} />
            {d.decision === "expired" ? (
              <span>A aprovação de <code>{d.tool ?? "ferramenta"}</code> expirou</span>
            ) : (
              <span>Você {DECISION_TEXT[d.decision] ?? d.decision} <code>{d.tool ?? "ferramenta"}</code></span>
            )}
            <time dateTime={d.ts}>{formatHm(d.ts)}</time>
          </span>
        </div>
      ))}

      {turn.status === "running" && connectCards}
      {turn.status === "running" ? (
        <Thinking agentId={agentId} since={turn.segmentStartedAt} tools={turn.tools} />
      ) : (
        <div className={`card-msg status-${turn.status}`}>
          {turn.status === "ok" &&
            (turn.reply?.trim() === "NO_REPLY" ? (
              <p className="muted">Nada a relatar. O bot respondeu <code>NO_REPLY</code>, então nenhuma entrega foi feita.</p>
            ) : turn.reply ? (
              <Markdown source={turn.reply} />
            ) : (
              <p className="muted">Terminou sem texto de resposta.</p>
            ))}

          {connectCards}

          {turn.status === "waiting_approval" && turn.approvalId && (
            <ApprovalCard approvalId={turn.approvalId} tool={approval?.tool ?? turn.approvalTool} args={approval?.args ?? turn.approvalArgs} />
          )}

          {turn.status === "error" && (
            <div className="callout callout-fail" role="alert">
              <Icon name="alert" size={16} />
              <div className="callout-body">
                <span className="callout-title">A execução falhou</span>
                <pre className="callout-text">{turn.error}</pre>
                {onRetry && turn.initiator === "manual" && turn.message && (
                  <button type="button" className="btn" onClick={() => onRetry(turn.message!)}>
                    <Icon name="refresh" size={14} /> Tentar de novo
                  </button>
                )}
              </div>
            </div>
          )}
          {turn.status === "expired" && <p className="muted">A execução parou: a aprovação expirou sem decisão.</p>}
          {turn.status === "denied" && <p className="muted">A política negou a execução.</p>}

          <RunSummary turn={turn} />
        </div>
      )}
    </article>
  );
}
