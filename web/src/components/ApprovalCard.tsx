import { full } from "../lib/format.ts";
import { decide, useStore } from "../store/store.ts";
import { Icon } from "./Icon.tsx";

type Props = {
  approvalId: string;
  tool?: string;
  args?: unknown;
  /** Shown in the cross-agent list. */
  agentName?: string;
  onOpenAgent?: () => void;
  createdAt?: string;
};

export function ApprovalCard({ approvalId, tool, args, agentName, onOpenAgent }: Props) {
  const deciding = useStore((s) => s.deciding[approvalId]);
  const error = useStore((s) => s.approvalErrors[approvalId]);
  const text = full(args);

  return (
    <section className="approval" aria-label={`Aprovação de ${tool ?? "ferramenta"}`}>
      <header className="approval-head">
        <Icon name="shield" size={14} />
        <span>
          {agentName ? (
            <>
              <button type="button" className="link-btn strong" onClick={onOpenAgent}>
                {agentName}
              </button>{" "}
              quer usar
            </>
          ) : (
            "Precisa da sua aprovação para usar"
          )}{" "}
          <code>{tool ?? "ferramenta"}</code>
        </span>
      </header>
      {text && <pre className="code-block approval-args">{text}</pre>}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="approval-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={!!deciding}
          onClick={() => decide(approvalId, "approve")}
        >
          <Icon name="check" size={14} />
          {deciding === "approve" ? "Aprovando…" : "Aprovar"}
        </button>
        <button type="button" className="btn" disabled={!!deciding} onClick={() => decide(approvalId, "reject")}>
          <Icon name="x" size={14} />
          {deciding === "reject" ? "Recusando…" : "Recusar"}
        </button>
        {deciding === "approve" && <span className="muted small">o run retoma depois da aprovação</span>}
      </div>
    </section>
  );
}
