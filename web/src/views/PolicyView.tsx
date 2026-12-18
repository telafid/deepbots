import { useEffect, useState, type FormEvent } from "react";
import { ApiError, api } from "../api/client.ts";
import { Avatar } from "../components/Avatar.tsx";
import { Icon } from "../components/Icon.tsx";
import { ruleText } from "../lib/describe.ts";
import { ARCHITECT_ID, type Simulation } from "../lib/types.ts";
import { useStore } from "../store/store.ts";
import { ViewFrame } from "./ViewFrame.tsx";

const list = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);

/** Read-only what-if over a bot's grant. The API never saves anything from here. */
export function PolicyView() {
  const bots = useStore((s) => s.agents.filter((a) => a.id !== ARCHITECT_ID));
  const preset = useStore((s) => s.simulateBot);
  const [botId, setBotId] = useState(preset ?? bots[0]?.id ?? "");
  const [query, setQuery] = useState("");
  const [add, setAdd] = useState("");
  const [remove, setRemove] = useState("");
  const [toolsAllow, setToolsAllow] = useState("");
  const [result, setResult] = useState<Simulation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (preset) setBotId(preset);
  }, [preset]);

  const run = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!botId) return;
    setBusy(true);
    setError(null);
    const q = query.trim();
    // A capability has a kind the parser knows ("fs.read", "browser:*.a.com"); anything else is a tool name.
    const isCap = /^(fs\.|shell$|todo$|subagents$|memory$|skills$|browser:|approval:|host\.git:|mcp:)/.test(q);
    try {
      setResult(await api.simulate({
        botId,
        ...(q ? (isCap ? { capability: q } : { tool: q }) : {}),
        ...(add.trim() ? { add: list(add) } : {}),
        ...(remove.trim() ? { remove: list(remove) } : {}),
        ...(toolsAllow.trim() ? { toolsAllow: list(toolsAllow) } : {}),
      }));
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) setError((err as Error).message);
      setResult(null);
    } finally {
      setBusy(false);
    }
  };

  // A fresh bot shows its current policy at once.
  useEffect(() => {
    if (botId) void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId]);

  const d = result?.decision;

  return (
    <ViewFrame title="Simulador de política" sub="Pergunte se um bot pode usar uma ferramenta, e por quê. Nada é salvo.">
      {bots.length === 0 ? (
        <div className="empty"><p>Nenhum bot ainda. Peça ao arquiteto para criar um.</p></div>
      ) : (
        <form className="sim-form" onSubmit={run}>
          <div className="bot-pick" role="radiogroup" aria-label="Bot">
            {bots.map((b) => (
              <button key={b.id} type="button" role="radio" aria-checked={botId === b.id} onClick={() => setBotId(b.id)}>
                <Avatar id={b.id} size={24} /> {b.name}
              </button>
            ))}
          </div>
          <label className="field field-big">
            <span>Ferramenta ou capacidade</span>
            <div className="field-row">
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="write_file, browser_open, browser:*.github.com…"
                spellCheck={false}
              />
              <button type="submit" className="send" disabled={busy} aria-label="Simular">
                <Icon name="arrowUp" size={18} />
              </button>
            </div>
          </label>
          <details className="whatif">
            <summary>E se o grant mudar?</summary>
            <div className="whatif-grid">
              <label className="field">
                <span>Adicionar</span>
                <input value={add} onChange={(e) => setAdd(e.target.value)} placeholder="fs.write, memory" spellCheck={false} />
              </label>
              <label className="field">
                <span>Remover</span>
                <input value={remove} onChange={(e) => setRemove(e.target.value)} placeholder="shell" spellCheck={false} />
              </label>
              <label className="field">
                <span>toolsAllow de uma automação</span>
                <input value={toolsAllow} onChange={(e) => setToolsAllow(e.target.value)} placeholder="fs.read" spellCheck={false} />
              </label>
            </div>
          </details>
        </form>
      )}

      {error && <p className="callout callout-fail" role="alert"><Icon name="alert" size={16} /> {error}</p>}

      {result && (
        <div className="sim-result" aria-live="polite">
          {d && (
            <div className={`verdict verdict-${d.decision}`}>
              <span className="verdict-word">{d.decision === "allowed" ? "Pode" : "Não pode"}</span>
              <div>
                <p className="verdict-q">
                  <code>{d.target}</code>
                </p>
                <p>{ruleText(d.rule)}</p>
                {d.capabilities.length > 0 && (
                  <p className="muted small">
                    Liberado por {d.capabilities.map((c) => <code key={c}>{c}</code>)}
                  </p>
                )}
              </div>
            </div>
          )}
          {!result.runnable && (
            <div className="callout callout-fail">
              <Icon name="alert" size={16} />
              <div>
                <strong>Com este grant o bot não roda.</strong>
                <ul>{result.problems.map((p) => <li key={p}>{p}</li>)}</ul>
              </div>
            </div>
          )}
          <div className="sim-cols">
            <section>
              <h3 className="section-h">Capacidades efetivas</h3>
              {result.effective.length ? (
                <ul className="chips">{result.effective.map((c) => <li key={c}><code>{c}</code></li>)}</ul>
              ) : <p className="muted">Nenhuma.</p>}
            </section>
            <section>
              <h3 className="section-h">Ferramentas que o bot vê</h3>
              {result.tools.length ? (
                <ul className="chips">
                  {result.tools.map((t) => (
                    <li key={t} className={result.gated.includes(t) ? "is-gated" : ""}>
                      <code>{t}</code>
                      {result.gated.includes(t) && <Icon name="shield" size={12} />}
                    </li>
                  ))}
                </ul>
              ) : <p className="muted">Nenhuma.</p>}
              {result.gated.length > 0 && <p className="muted small">As marcadas com o escudo esperam aprovação humana a cada chamada.</p>}
            </section>
          </div>
        </div>
      )}
    </ViewFrame>
  );
}
