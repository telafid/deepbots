import { useState } from "react";
import type { ToolStep } from "../lib/conversation.ts";
import { full, preview } from "../lib/format.ts";
import { Icon } from "./Icon.tsx";

const STATE_LABEL: Record<ToolStep["state"], string> = {
  running: "rodando", ok: "ok", error: "erro", denied: "negada",
};

export function ToolRow({ step }: { step: ToolStep }) {
  const [open, setOpen] = useState(false);
  const args = preview(step.args, 90);
  const result = preview(step.result, 90);
  return (
    <li className={`tool-row state-${step.state}${open ? " is-open" : ""}`}>
      <button type="button" className="tool-row-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="chevron" size={12} className="chev" />
        <code className="tool-name">{step.tool}</code>
        <span className="tool-preview">
          {args && <span className="tool-args">{args}</span>}
          {result && (
            <span className="tool-result">
              <span className="visually-hidden">resultado: </span>
              {result}
            </span>
          )}
        </span>
        <span className={`badge badge-${step.state}`}>{STATE_LABEL[step.state]}</span>
      </button>
      {open && (
        <div className="tool-row-body">
          <div className="kv-label">Argumentos</div>
          <pre className="code-block">{full(step.args) || "—"}</pre>
          <div className="kv-label">Resultado</div>
          <pre className="code-block">{step.state === "running" ? "ainda rodando…" : full(step.result) || "—"}</pre>
        </div>
      )}
    </li>
  );
}

export function ToolList({ steps }: { steps: ToolStep[] }) {
  if (!steps.length) return <p className="muted small tool-empty">Nenhuma ferramenta usada.</p>;
  return (
    <ol className="tool-list">
      {steps.map((s, i) => (
        <ToolRow key={`${s.ts}-${i}`} step={s} />
      ))}
    </ol>
  );
}
