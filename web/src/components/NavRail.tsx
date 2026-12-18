import type { IconName } from "./Icon.tsx";
import { needsLogin } from "../lib/connections.ts";
import { FEED_LAG_TEXT } from "../lib/feedLag.ts";
import { Icon } from "./Icon.tsx";
import { logout, setView, useStore, type View } from "../store/store.ts";

type Item = { view: View; icon: IconName; label: string };

const ITEMS: Item[] = [
  { view: "chat", icon: "chat", label: "Conversas" },
  { view: "approvals", icon: "shield", label: "Aprovações" },
  { view: "skills", icon: "sparkle", label: "Skills" },
  { view: "automations", icon: "bolt", label: "Automações" },
  { view: "connections", icon: "plug", label: "Conexões" },
  { view: "activity", icon: "pulse", label: "Atividade" },
  { view: "policy", icon: "scale", label: "Simulador de política" },
];

const SSE_LABEL = { open: "Ao vivo", connecting: "Conectando…", retrying: "Reconectando…" } as const;

export function NavRail({ onNavigate }: { onNavigate: () => void }) {
  const view = useStore((s) => s.view);
  const approvals = useStore((s) => s.approvals.length);
  const pendingSkills = useStore((s) => (s.skills ?? []).filter((k) => k.status === "pending").length);
  const logins = useStore((s) => (s.mcpServers ?? []).filter(needsLogin).length);
  const sse = useStore((s) => s.sse);
  const feedLag = useStore((s) => s.feedLag);
  const liveLabel = feedLag !== "ok" && sse === "open" ? FEED_LAG_TEXT[feedLag] : SSE_LABEL[sse];
  const jaegerUrl = useStore((s) => s.jaegerUrl);
  const badges: Partial<Record<View, number>> = { approvals, skills: pendingSkills, connections: logins };

  return (
    <nav className="rail" aria-label="Navegação">
      <div className="rail-mark" title="deepbots">
        <svg viewBox="0 0 40 40" width="40" height="40" aria-hidden="true">
          <rect x="4" y="4" width="32" height="32" rx="11" fill="var(--fg)" />
          <ellipse cx="15" cy="19" rx="3.2" ry="4" fill="var(--bg)" />
          <ellipse cx="25" cy="19" rx="3.2" ry="4" fill="var(--bg)" />
        </svg>
      </div>
      <ul className="rail-items">
        {ITEMS.map((it) => (
          <li key={it.view}>
            <button
              type="button"
              className={`rail-btn${view === it.view ? " is-active" : ""}`}
              aria-current={view === it.view ? "page" : undefined}
              aria-label={it.label}
              data-tip={it.label}
              onClick={() => {
                setView(it.view);
                onNavigate();
              }}
            >
              <Icon name={it.icon} size={20} />
              {badges[it.view] ? <span className="rail-badge">{badges[it.view]}</span> : null}
            </button>
          </li>
        ))}
      </ul>
      <div className="rail-foot">
        <span className={`rail-live sse-${feedLag === "late" ? "retrying" : sse}`} role="status" data-tip={liveLabel} aria-label={liveLabel} tabIndex={0}>
          <span className="live-dot" />
        </span>
        <a className="rail-btn" href={jaegerUrl} target="_blank" rel="noopener noreferrer" aria-label="Traces no Jaeger" data-tip="Traces no Jaeger">
          <Icon name="external" size={18} />
        </a>
        <button type="button" className="rail-btn" onClick={logout} aria-label="Sair" data-tip="Sair">
          <Icon name="logout" size={18} />
        </button>
      </div>
    </nav>
  );
}
