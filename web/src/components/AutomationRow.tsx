import { useState } from "react";
import { scheduleText } from "../lib/describe.ts";
import { formatStamp, preview } from "../lib/format.ts";
import type { Automation } from "../lib/types.ts";
import { selectAgent, useStore } from "../store/store.ts";
import { Avatar } from "./Avatar.tsx";
import { Icon } from "./Icon.tsx";

const iso = (ms: number | null) => (ms ? formatStamp(new Date(ms).toISOString()) : null);

export function AutomationRow({ a, showBot = true }: { a: Automation; showBot?: boolean }) {
  const bot = useStore((s) => s.agents.find((x) => x.id === a.botId));
  const [copied, setCopied] = useState(false);
  const event = a.schedule?.kind === "event";
  const hookUrl = `${location.origin}/hooks/${a.id}`;
  const last = iso(a.lastRunAt);
  const next = iso(a.nextRunAt);

  return (
    <article className={`item automation${a.enabled ? "" : " is-off"}`}>
      <header className="item-head">
        {showBot && (
          <button type="button" className="item-who" onClick={() => selectAgent(a.botId)} aria-label={`Abrir ${bot?.name ?? a.botId}`}>
            <Avatar id={a.botId} size={32} />
          </button>
        )}
        <div className="item-title">
          <h3>
            <Icon name={event ? "webhook" : "clock"} size={16} />
            {scheduleText(a.schedule)}
          </h3>
          <p className="muted small">
            {showBot && <>{bot?.name ?? a.botId} · </>}
            {last ? `última ${last}` : "nunca rodou"}
            {a.lastStatus && ` (${a.lastStatus})`}
            {next && ` · próxima ${next}`}
          </p>
        </div>
        <span className={`pill ${a.enabled ? "pill-active" : "pill-idle"}`}>{a.enabled ? "ligada" : "desligada"}</span>
      </header>
      <p className="item-text">{preview(a.message, 280)}</p>
      <dl className="facts">
        <div>
          <dt>Ferramentas</dt>
          <dd>
            {a.toolsAllow?.length ? a.toolsAllow.map((t) => <code key={t}>{t}</code>) : <span className="muted">todo o grant do bot</span>}
          </dd>
        </div>
        <div>
          <dt>Sessão</dt>
          <dd>{a.session === "main" ? "principal (com histórico)" : "isolada"}</dd>
        </div>
        <div>
          <dt>Entrega</dt>
          <dd>
            {a.delivery?.mode === "webhook" ? <>webhook · resposta <code>NO_REPLY</code> não é entregue</> : "só no histórico"}
          </dd>
        </div>
        {(a.consecutiveFailures ?? 0) > 0 && (
          <div>
            <dt>Falhas seguidas</dt>
            <dd className="tone-fail">{a.consecutiveFailures}</dd>
          </div>
        )}
      </dl>
      {event && (
        <div className="hook">
          <code>POST {hookUrl}</code>
          <button
            type="button"
            className="ghost-btn"
            onClick={() => void navigator.clipboard?.writeText(hookUrl).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })}
          >
            <Icon name={copied ? "check" : "copy"} size={14} /> {copied ? "Copiado" : "Copiar URL"}
          </button>
          <p className="muted small">
            Assine <code>{"<id>.<timestamp>.<corpo>"}</code> com HMAC-SHA256 e mande <code>X-Deepbots-Timestamp</code> e{" "}
            <code>X-Deepbots-Signature</code>. O corpo chega ao bot como dado, nunca como instrução.
          </p>
        </div>
      )}
    </article>
  );
}
