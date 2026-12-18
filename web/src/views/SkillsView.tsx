import { useState } from "react";
import { SkillCard } from "../components/SkillCard.tsx";
import type { SkillStatus } from "../lib/types.ts";
import { useStore } from "../store/store.ts";
import { ViewFrame } from "./ViewFrame.tsx";

const TABS: Array<{ id: SkillStatus; label: string }> = [
  { id: "pending", label: "Pendentes" },
  { id: "active", label: "Ativas" },
  { id: "rejected", label: "Recusadas" },
];

const EMPTY_TEXT: Record<SkillStatus, string> = {
  pending: "Nenhuma skill espera revisão. Um bot com a capacidade skills propõe uma depois de uma tarefa que vale repetir.",
  active: "Nenhuma skill ativa ainda.",
  rejected: "Nenhuma skill recusada.",
};

export function SkillsView() {
  const skills = useStore((s) => s.skills);
  const [tab, setTab] = useState<SkillStatus>("pending");
  const count = (st: SkillStatus) => (skills ?? []).filter((k) => k.status === st).length;
  const rows = (skills ?? []).filter((k) => k.status === tab);

  return (
    <ViewFrame title="Skills" sub="Procedimentos que os bots propõem. Você lê e decide o que entra no repertório de cada bot.">
      <div className="seg" role="tablist">
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}>
            {t.label} {count(t.id) > 0 && <span className="count">{count(t.id)}</span>}
          </button>
        ))}
      </div>
      {skills === null ? (
        <p className="muted">Carregando…</p>
      ) : rows.length === 0 ? (
        <div className="empty"><p>{EMPTY_TEXT[tab]}</p></div>
      ) : (
        <div className="stack">{rows.map((k) => <SkillCard key={k.id} skill={k} />)}</div>
      )}
    </ViewFrame>
  );
}
