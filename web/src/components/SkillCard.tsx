import { useState } from "react";
import { formatStamp } from "../lib/format.ts";
import type { Skill } from "../lib/types.ts";
import { decideSkill, selectAgent, useStore } from "../store/store.ts";
import { Avatar } from "./Avatar.tsx";
import { Icon } from "./Icon.tsx";
import { Markdown } from "./Markdown.tsx";

const STATUS = { pending: "pendente", active: "ativa", rejected: "recusada" } as const;

/** A procedure a bot proposed. Text only: activating it grants nothing. */
export function SkillCard({ skill, showBot = true }: { skill: Skill; showBot?: boolean }) {
  const [open, setOpen] = useState(skill.status === "pending");
  const bot = useStore((s) => s.agents.find((a) => a.id === skill.botId));
  const deciding = useStore((s) => s.skillDeciding[skill.id]);
  const error = useStore((s) => s.skillErrors[skill.id]);

  return (
    <article className={`item skill status-${skill.status}`}>
      <header className="item-head">
        {showBot && (
          <button type="button" className="item-who" onClick={() => selectAgent(skill.botId)} aria-label={`Abrir ${bot?.name ?? skill.botId}`}>
            <Avatar id={skill.botId} size={32} />
          </button>
        )}
        <div className="item-title">
          <h3>
            <code>{skill.name}</code>
          </h3>
          <p className="muted small">
            {showBot && <>{bot?.name ?? skill.botId} · </>}proposta {formatStamp(skill.createdAt)}
            {skill.decidedAt && <> · decidida {formatStamp(skill.decidedAt)}</>}
          </p>
        </div>
        <span className={`pill pill-${skill.status}`}>{STATUS[skill.status]}</span>
      </header>
      <p className="item-text">{skill.description}</p>
      <button type="button" className="ghost-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="chevron" size={12} className={open ? "chev is-down" : "chev"} />
        {open ? "Ocultar o procedimento" : "Ler o procedimento"}
      </button>
      {open && (
        <div className="skill-body">
          <Markdown source={skill.body} />
        </div>
      )}
      {skill.status === "pending" && (
        <>
          <p className="muted small">Uma skill é só texto: ativar não dá nenhuma capacidade nova ao bot.</p>
          {error && <p className="form-error" role="alert">{error}</p>}
          <div className="actions">
            <button type="button" className="btn btn-primary" disabled={!!deciding} onClick={() => decideSkill(skill.id, "approve")}>
              <Icon name="check" size={14} /> {deciding === "approve" ? "Ativando…" : "Ativar"}
            </button>
            <button type="button" className="btn" disabled={!!deciding} onClick={() => decideSkill(skill.id, "reject")}>
              <Icon name="x" size={14} /> {deciding === "reject" ? "Recusando…" : "Recusar"}
            </button>
          </div>
        </>
      )}
    </article>
  );
}
