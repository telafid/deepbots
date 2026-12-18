import { useMemo, useState } from "react";
import { summarize, type AgentSummary } from "../lib/agentSummary.ts";
import { listTime } from "../lib/format.ts";
import { ARCHITECT_ID } from "../lib/types.ts";
import { useNow } from "../lib/useNow.ts";
import { seedComposer, selectAgent, useStore } from "../store/store.ts";
import { Avatar } from "./Avatar.tsx";
import { Icon } from "./Icon.tsx";

type Filter = "all" | "unread";

export function AgentList({ onPick }: { onPick: () => void }) {
  const agents = useStore((s) => s.agents);
  const runs = useStore((s) => s.runs);
  const live = useStore((s) => s.live);
  const approvals = useStore((s) => s.approvals);
  const feed = useStore((s) => s.feed);
  const seen = useStore((s) => s.seen);
  const selected = useStore((s) => s.selected);
  const now = useNow(30_000);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [closed, setClosed] = useState<Record<string, boolean>>({});

  const rows = useMemo(
    () => agents.map((a) => summarize(a, runs[a.id], live[a.id], approvals, feed, seen[a.id], now))
      .map((r) => (r.agent.id === selected ? { ...r, unread: false } : r)),
    [agents, runs, live, approvals, feed, seen, now, selected],
  );
  const unread = rows.filter((r) => r.unread).length;
  const q = query.trim().toLowerCase();
  const shown = rows.filter((r) =>
    (filter === "all" || r.unread || r.approvals > 0) &&
    (!q || r.agent.name.toLowerCase().includes(q) || r.agent.purpose?.toLowerCase().includes(q)));

  const groups: Array<{ key: string; label: string; items: AgentSummary[] }> = [
    { key: "system", label: "Arquitetura", items: shown.filter((r) => r.agent.id === ARCHITECT_ID) },
    {
      key: "bots", label: "Bots",
      items: shown.filter((r) => r.agent.id !== ARCHITECT_ID)
        .sort((a, b) => (b.approvals - a.approvals) || (b.lastTs ?? "").localeCompare(a.lastTs ?? "")),
    },
  ];

  const pick = (id: string) => {
    selectAgent(id);
    onPick();
  };

  return (
    <aside className="list" aria-label="Agentes">
      <div className="list-top">
        <label className="search">
          <Icon name="search" size={16} />
          <input
            type="search"
            placeholder="Pesquisar"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Pesquisar agentes"
          />
        </label>
        <button
          type="button"
          className="round-btn"
          aria-label="Novo bot"
          data-tip="Novo bot"
          onClick={() => {
            seedComposer(ARCHITECT_ID, "Crie um bot que ");
            onPick();
          }}
        >
          <Icon name="plus" size={18} />
        </button>
      </div>
      <div className="list-tabs" role="tablist" aria-label="Filtro">
        <button type="button" role="tab" aria-selected={filter === "all"} onClick={() => setFilter("all")}>
          Todos
        </button>
        <button type="button" role="tab" aria-selected={filter === "unread"} onClick={() => setFilter("unread")}>
          Não lidas {unread > 0 && <span className="count">{unread}</span>}
        </button>
      </div>
      <div className="list-scroll">
        {groups.map((g) => g.items.length > 0 && (
          <section key={g.key} className="group">
            <button
              type="button"
              className="group-head"
              aria-expanded={!closed[g.key]}
              onClick={() => setClosed((c) => ({ ...c, [g.key]: !c[g.key] }))}
            >
              <Icon name="folder" size={16} />
              <span>{g.label}</span>
              <Icon name="chevronDown" size={14} className="chev" />
            </button>
            {!closed[g.key] && (
              <ul>
                {g.items.map((r) => (
                  <li key={r.agent.id}>
                    <AgentItem r={r} active={r.agent.id === selected} onPick={() => pick(r.agent.id)} />
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))}
        {shown.length === 0 && (
          <p className="list-empty">
            {filter === "unread" ? "Nada novo. Tudo que os agentes fizeram já passou pelos seus olhos." : "Nenhum agente com esse nome."}
          </p>
        )}
      </div>
    </aside>
  );
}

function AgentItem({ r, active, onPick }: { r: AgentSummary; active: boolean; onPick: () => void }) {
  const role = r.agent.id === ARCHITECT_ID ? "cria bots" : r.agent.model;
  return (
    <button
      type="button"
      className={`agent${active ? " is-active" : ""}${r.unread ? " is-unread" : ""} tone-${r.status.tone}`}
      aria-current={active ? "true" : undefined}
      onClick={onPick}
    >
      <span className="agent-av">
        <Avatar id={r.agent.id} size={44} badge={r.approvals || undefined} />
        {r.status.tone === "run" && <span className="agent-ring" aria-hidden="true" />}
      </span>
      <span className="agent-main">
        <span className="agent-line">
          <span className="agent-name">{r.agent.id === ARCHITECT_ID ? "Arquiteto" : r.agent.name}</span>
          {role && <span className="chip">{role}</span>}
          {r.lastTs && (
            <time className="agent-time" dateTime={r.lastTs}>
              {listTime(r.lastTs)}
            </time>
          )}
        </span>
        <span className="agent-preview">
          {r.status.tone === "fail" && <span className="sr-only">Erro: </span>}
          {r.preview}
        </span>
      </span>
    </button>
  );
}
