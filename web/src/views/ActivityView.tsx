import { useState } from "react";
import { Avatar } from "../components/Avatar.tsx";
import { describeEntry } from "../lib/describe.ts";
import { formatClock, plainText, preview } from "../lib/format.ts";
import { ARCHITECT_ID, type AuditEntry } from "../lib/types.ts";
import { selectAgent, useStore } from "../store/store.ts";
import { ViewFrame } from "./ViewFrame.tsx";

type Filter = "all" | "denied" | "human" | "events";

const FILTERS: Array<{ id: Filter; label: string; test: (e: AuditEntry) => boolean }> = [
  { id: "all", label: "Tudo", test: () => true },
  { id: "denied", label: "Negações", test: (e) => e.kind === "tool_denied" || e.kind === "event_rejected" || (e.kind === "memory_append" && e.decision !== "ok") },
  { id: "human", label: "Decisões humanas", test: (e) => e.kind === "approval" || e.kind.startsWith("skill_") || e.kind === "grant" || e.kind === "revoke" },
  { id: "events", label: "Automações e eventos", test: (e) => e.kind.startsWith("automation_") || e.kind.startsWith("event_") },
];

export function ActivityView() {
  const feed = useStore((s) => s.feed);
  const agents = useStore((s) => s.agents);
  const [filter, setFilter] = useState<Filter>("all");
  const nameOf = (id: string | null) => (!id ? "operador" : id === ARCHITECT_ID ? "Arquiteto" : (agents.find((a) => a.id === id)?.name ?? id));
  const test = FILTERS.find((f) => f.id === filter)!.test;
  const rows = feed.filter((e) => e.kind !== "tool_result" && test(e));

  return (
    <ViewFrame title="Atividade" sub="A auditoria ao vivo. Cada linha foi gravada antes da ação.">
      <div className="seg" role="tablist">
        {FILTERS.map((f) => (
          <button key={f.id} type="button" role="tab" aria-selected={filter === f.id} onClick={() => setFilter(f.id)}>
            {f.label}
          </button>
        ))}
      </div>
      {rows.length === 0 ? (
        <div className="empty"><p>Nada aqui ainda. Tudo que os agentes fizerem aparece em tempo real.</p></div>
      ) : (
        <ol className="feed">
          {rows.map((e) => {
            const d = describeEntry(e);
            const detail = e.reason ? preview(plainText(e.reason), 140) : "";
            return (
              <li key={e.seq}>
                <button type="button" className="feed-row" disabled={!e.botId} onClick={() => e.botId && selectAgent(e.botId)}>
                  <time dateTime={e.ts}>{formatClock(e.ts)}</time>
                  {e.botId ? <Avatar id={e.botId} size={24} /> : <span className="feed-sys" />}
                  <span className="feed-text">
                    <strong>{nameOf(e.botId)}</strong> <span className={`tone-${d.tone}`}>{d.label}</span>
                    {e.tool && <> <code>{e.tool}</code></>}
                    {detail && <span className="feed-detail">{detail}</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </ViewFrame>
  );
}
