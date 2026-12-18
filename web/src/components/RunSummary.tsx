import { useState } from "react";
import type { Turn } from "../lib/conversation.ts";
import { formatDuration, formatTokens, formatUsd, plural } from "../lib/format.ts";
import { traceUrl } from "../lib/jaeger.ts";
import { useStore } from "../store/store.ts";
import { Icon } from "./Icon.tsx";
import { ToolList } from "./ToolRow.tsx";

/** CSV of the first markdown table in `md`, or null when it has none. */
export function firstTableCsv(md: string): string | null {
  const lines = md.split("\n");
  const start = lines.findIndex((l, i) => l.trim().startsWith("|") && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? ""));
  if (start < 0) return null;
  const rows: string[][] = [];
  for (let i = start; i < lines.length && lines[i]!.trim().startsWith("|"); i++) {
    if (i === start + 1) continue;
    rows.push(lines[i]!.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
  }
  return rows.map((r) => r.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(",")).join("\n");
}

function CopyButton({ label, text }: { label: string; text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="ghost-btn"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
    >
      <Icon name={done ? "check" : "copy"} size={14} />
      {done ? "Copiado" : label}
    </button>
  );
}

/** The quiet footer of an answer: what the run cost, its steps on demand, copy actions, the trace. */
export function RunSummary({ turn }: { turn: Turn }) {
  const [open, setOpen] = useState(false);
  const jaegerUrl = useStore((s) => s.jaegerUrl);
  const u = turn.usage;
  const ms = u?.durationMs || (turn.endedAt ? Date.parse(turn.endedAt) - Date.parse(turn.startedAt) : 0);
  const toolCount = Math.max(turn.tools.length, u?.toolCalls ?? 0);
  const denied = turn.tools.filter((t) => t.state === "denied").length;

  const parts = [formatDuration(ms)];
  if (toolCount > 0) parts.push(plural(toolCount, "passo", "passos"));
  if (u && u.inputTokens + u.outputTokens > 0) parts.push(formatTokens(u.inputTokens + u.outputTokens));
  if (u?.costUsd != null) parts.push(formatUsd(u.costUsd));
  const csv = turn.reply ? firstTableCsv(turn.reply) : null;

  return (
    <div className="run-foot">
      <div className="run-foot-bar">
        <button type="button" className="ghost-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name="chevron" size={12} className={open ? "chev is-down" : "chev"} />
          {parts.join(" · ")}
          {denied > 0 && <span className="pill pill-fail">{plural(denied, "negada", "negadas")}</span>}
        </button>
        <span className="run-foot-actions">
          {turn.reply && <CopyButton label="Copiar como Markdown" text={turn.reply} />}
          {csv && <CopyButton label="Copiar como CSV" text={csv} />}
          <a className="ghost-btn" href={traceUrl(jaegerUrl, turn.runId, turn.startedAt, turn.endedAt)} target="_blank" rel="noopener noreferrer">
            <Icon name="external" size={14} /> Trace
          </a>
        </span>
      </div>
      {open && (
        <div className="run-foot-body">
          {u?.model && (
            <p className="muted small">
              <code>{u.model}</code> · {plural(u.llmCalls, "chamada ao modelo", "chamadas ao modelo")} · {formatTokens(u.inputTokens)} de
              entrada, {formatTokens(u.outputTokens)} de saída
            </p>
          )}
          <ToolList steps={turn.tools} />
        </div>
      )}
    </div>
  );
}
