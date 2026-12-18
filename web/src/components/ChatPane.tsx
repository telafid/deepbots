import { Fragment, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { agentStatus } from "../lib/agentStatus.ts";
import { buildConversation } from "../lib/conversation.ts";
import { dayLabel, sameDay } from "../lib/format.ts";
import { ARCHITECT_ID } from "../lib/types.ts";
import { useNow } from "../lib/useNow.ts";
import { dismissPending, getState, loadHistory, seedComposer, send, setDrawer, useStore } from "../store/store.ts";
import { Avatar } from "./Avatar.tsx";
import { Composer } from "./Composer.tsx";
import { Icon } from "./Icon.tsx";
import { Thinking } from "./Thinking.tsx";
import { OperatorMessage, TurnView } from "./TurnView.tsx";

const EMPTY: never[] = [];

const ARCHITECT_IDEAS = [
  "Crie um bot que revisa os PRs abertos do repositório px-docs toda manhã",
  "Liste os bots e diga o que cada um pode fazer",
  "Crie uma automação que roda quando o CI chamar o webhook",
];

type Props = { onOpenList: () => void; listHidden: boolean; onToggleList: () => void };

export function ChatPane({ onOpenList, listHidden, onToggleList }: Props) {
  const id = useStore((s) => s.selected);
  const agent = useStore((s) => s.agents.find((a) => a.id === s.selected));
  const entries = useStore((s) => s.entries[s.selected] ?? EMPTY);
  const history = useStore((s) => s.history[s.selected]);
  const pending = useStore((s) => s.pending[s.selected]);
  const run = useStore((s) => s.runs[s.selected]);
  const live = useStore((s) => s.live[s.selected]);
  const hasApproval = useStore((s) => s.approvals.some((a) => a.botId === s.selected));
  const drawer = useStore((s) => s.drawer);
  const now = useNow(15_000);

  const isArchitect = id === ARCHITECT_ID;
  const turns = useMemo(() => buildConversation(entries), [entries]);
  const name = isArchitect ? "Arquiteto" : (agent?.name ?? id);
  const status = agentStatus(run, live, hasApproval, now);
  const last = turns[turns.length - 1];
  const showPending = pending && !(pending.runId && turns.some((t) => t.runId === pending.runId));
  const empty = history === "ready" && turns.length === 0 && !showPending;

  // "Novo" marks the first turn newer than what the operator had seen when the chat opened.
  const seenAtOpen = useRef<{ id: string; ts?: string }>({ id: "" });
  if (seenAtOpen.current.id !== id) seenAtOpen.current = { id, ts: seenOf(id) };
  const firstNew = turns.find((t) => seenAtOpen.current.ts && t.startedAt > seenAtOpen.current.ts);

  const lockedReason =
    (showPending && !pending.error) || last?.status === "running" || run?.status === "running"
      ? `${name} está trabalhando`
      : last?.status === "waiting_approval" || run?.status === "waiting_approval"
        ? `${name} espera sua aprovação`
        : undefined;

  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [turns, showPending]);
  useEffect(() => {
    atBottom.current = true;
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [id]);

  const composer = (
    <Composer agentId={id} agentName={name} lockedReason={lockedReason} onSend={(t) => send(id, t)} />
  );

  return (
    <section className={`chat${empty ? " is-empty" : ""}`} aria-label={`Conversa com ${name}`}>
      <header className="topbar">
        <button type="button" className="icon-btn only-narrow" onClick={onOpenList} aria-label="Abrir agentes">
          <Icon name="menu" />
        </button>
        <button
          type="button"
          className="icon-btn only-wide"
          onClick={onToggleList}
          aria-label={listHidden ? "Mostrar a lista de agentes" : "Esconder a lista de agentes"}
          data-tip={listHidden ? "Mostrar lista" : "Esconder lista"}
        >
          <Icon name="sidebar" size={18} />
        </button>
        <div className="tab">
          <Avatar id={id} size={22} />
          <span className="tab-name">{name}</span>
          {agent?.purpose && !isArchitect && <span className="tab-sub">{agent.purpose}</span>}
        </div>
        <div className="topbar-right">
          <span className={`state tone-${status.tone}`} role="status">
            <span className="state-dot" />
            {status.label}
            {status.tool && <code>{status.tool}</code>}
          </span>
          {agent?.model && <span className="model">{agent.model}</span>}
          <button type="button" className="icon-btn" onClick={() => loadHistory(id, true)} aria-label="Recarregar" data-tip="Recarregar">
            <Icon name="refresh" size={18} />
          </button>
          {!isArchitect && (
            <button
              type="button"
              className={`icon-btn${drawer ? " is-on" : ""}`}
              onClick={() => setDrawer(!drawer)}
              aria-pressed={drawer}
              aria-label="Detalhes do bot"
              data-tip="Grants, memória, skills"
            >
              <Icon name="panel" size={18} />
            </button>
          )}
        </div>
      </header>

      <div
        className="chat-scroll"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div className="chat-col">
          {history === "loading" && turns.length === 0 && <ChatSkeleton />}
          {history === "error" && (
            <div className="callout callout-fail">
              <Icon name="alert" size={16} />
              <span>
                Não consegui carregar o histórico.{" "}
                <button type="button" className="link-btn" onClick={() => loadHistory(id, true)}>
                  Tentar de novo
                </button>
              </span>
            </div>
          )}

          {empty && (
            <div className="hello">
              <Avatar id={id} size={72} />
              <h1>{isArchitect ? "O que vamos construir?" : name}</h1>
              <p>
                {isArchitect
                  ? "O arquiteto cria e ajusta bots. Toda capacidade nova espera a sua aprovação."
                  : agent?.purpose || "Cada mensagem vira uma execução no sandbox do bot."}
              </p>
              {composer}
              {isArchitect && (
                <ul className="ideas">
                  {ARCHITECT_IDEAS.map((t) => (
                    <li key={t}>
                      <button type="button" onClick={() => seedComposer(id, t)}>
                        {t}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {turns.map((t, i) => (
            <Fragment key={t.runId}>
              {(i === 0 || !sameDay(turns[i - 1]!.startedAt, t.startedAt)) && (
                <div className="day">{dayLabel(t.startedAt, now)}</div>
              )}
              {t === firstNew && (
                <div className="new-mark" role="separator">
                  <span>Novo</span>
                </div>
              )}
              <TurnView
                turn={t}
                agentId={id}
                onRetry={t === last && !lockedReason ? (m) => send(id, m) : undefined}
              />
            </Fragment>
          ))}

          {showPending && (
            <article className="turn">
              <OperatorMessage text={pending.message} ts={pending.sentAt} />
              {pending.error ? (
                <div className="callout callout-fail" role="alert">
                  <Icon name="alert" size={16} />
                  <span>
                    Não enviei: {pending.error}{" "}
                    <button type="button" className="link-btn" onClick={() => dismissPending(id)}>
                      Descartar
                    </button>
                  </span>
                </div>
              ) : (
                <Thinking agentId={id} since={pending.sentAt} tools={[]} />
              )}
            </article>
          )}
        </div>
      </div>

      {!empty && <div className="dock">{composer}</div>}
    </section>
  );
}

/** Read once per chat open: the live value moves while the operator reads. */
const seenOf = (id: string): string | undefined => getState().seen[id];

function ChatSkeleton() {
  return (
    <div className="skeleton" aria-label="Carregando histórico">
      <div className="sk sk-op" />
      <div className="sk sk-card" />
      <div className="sk sk-op short" />
      <div className="sk sk-card short" />
    </div>
  );
}
