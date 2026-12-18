import { capabilityText } from "../lib/describe.ts";
import { formatBytes, formatStamp } from "../lib/format.ts";
import { openSimulator, loadMemory, setDrawer, useStore, type DrawerTab } from "../store/store.ts";
import { AutomationRow } from "./AutomationRow.tsx";
import { Avatar } from "./Avatar.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import { Markdown } from "./Markdown.tsx";
import { SkillCard } from "./SkillCard.tsx";

const TABS: Array<{ id: DrawerTab; label: string }> = [
  { id: "overview", label: "Acessos" },
  { id: "memory", label: "Memória" },
  { id: "skills", label: "Skills" },
  { id: "automations", label: "Automações" },
];

const GROUP_ICON: Record<string, IconName> = {
  Arquivos: "folder", Sandbox: "shield", "Memória e skills": "book", Navegador: "globe",
  "Aprovação humana": "shield", "Rede pelo host": "key", "Ferramentas MCP": "sliders", Outros: "key",
};

export function BotDrawer() {
  const id = useStore((s) => s.selected);
  const agent = useStore((s) => s.agents.find((a) => a.id === s.selected));
  const tab = useStore((s) => s.drawerTab);

  return (
    <aside className="drawer" aria-label={`Detalhes de ${agent?.name ?? id}`}>
      <header className="drawer-head">
        <Avatar id={id} size={36} />
        <div className="drawer-title">
          <h2>{agent?.name ?? id}</h2>
          <code className="muted small">{id}</code>
        </div>
        <button type="button" className="icon-btn" onClick={() => setDrawer(false)} aria-label="Fechar">
          <Icon name="x" size={18} />
        </button>
      </header>
      <div className="seg" role="tablist">
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setDrawer(true, t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <div className="drawer-body">
        {tab === "overview" && <Overview id={id} />}
        {tab === "memory" && <MemoryTab id={id} />}
        {tab === "skills" && <SkillsTab id={id} />}
        {tab === "automations" && <AutomationsTab id={id} />}
      </div>
    </aside>
  );
}

function Overview({ id }: { id: string }) {
  const agent = useStore((s) => s.agents.find((a) => a.id === id));
  const detail = useStore((s) => s.details[id]);
  const groups = new Map<string, Array<{ cap: string; text: string }>>();
  if (detail && detail !== "error") {
    for (const cap of detail.grants) {
      const d = capabilityText(cap);
      groups.set(d.group, [...(groups.get(d.group) ?? []), { cap, text: d.text }]);
    }
  }
  return (
    <>
      {agent?.purpose && <p className="lead">{agent.purpose}</p>}
      <p className="muted small">
        {agent?.model && <><code>{agent.model}</code> · </>}
        {agent?.createdAt && <>criado {formatStamp(agent.createdAt)}</>}
      </p>
      <h3 className="section-h">O que o bot pode fazer</h3>
      {detail === undefined && <p className="muted">Carregando…</p>}
      {detail === "error" && <p className="muted">Não consegui ler os grants.</p>}
      {detail && detail !== "error" && detail.grants.length === 0 && (
        <p className="muted">Nenhum grant. Um bot sem grant só conversa: ele não lê, não escreve e não acessa a rede.</p>
      )}
      {[...groups].map(([group, caps]) => (
        <section key={group} className="grant-group">
          <h4>
            <Icon name={GROUP_ICON[group] ?? "key"} size={14} /> {group}
          </h4>
          <ul>
            {caps.map((c) => (
              <li key={c.cap}>
                <span>{c.text}</span>
                <code>{c.cap}</code>
              </li>
            ))}
          </ul>
        </section>
      ))}
      <button type="button" className="btn" onClick={() => openSimulator(id)}>
        <Icon name="scale" size={14} /> Simular a política deste bot
      </button>
    </>
  );
}

function MemoryTab({ id }: { id: string }) {
  const doc = useStore((s) => s.memory[id]);
  const detail = useStore((s) => s.details[id]);
  const hasCap = detail && detail !== "error" && detail.grants.includes("memory");
  if (doc === undefined || doc === "loading") return <p className="muted">Carregando…</p>;
  if (doc === "off") return <p className="muted">O servidor roda sem pasta de dados, então a memória está desligada.</p>;
  if (doc === "error") {
    return (
      <p className="muted">
        Não consegui ler a memória.{" "}
        <button type="button" className="link-btn" onClick={() => loadMemory(id)}>Tentar de novo</button>
      </p>
    );
  }
  const pct = Math.min(100, Math.round((doc.bytes / doc.maxBytes) * 100));
  return (
    <>
      {!hasCap && <p className="callout">Este bot não tem a capacidade <code>memory</code>. Ele não lê nem escreve estas notas.</p>}
      <div className="meter" aria-label={`Memória usada: ${pct}%`}>
        <span style={{ width: `${pct}%` }} />
      </div>
      <p className="muted small">{formatBytes(doc.bytes)} de {formatBytes(doc.maxBytes)}. O bot só acrescenta, uma nota por linha.</p>
      {doc.content.trim() ? (
        <div className="memory-doc">
          <Markdown source={doc.content} />
        </div>
      ) : (
        <p className="muted">Nenhuma nota ainda. Quando o bot aprender algo que vale guardar, a nota aparece aqui.</p>
      )}
    </>
  );
}

function SkillsTab({ id }: { id: string }) {
  const skills = useStore((s) => s.skills);
  const mine = (skills ?? []).filter((k) => k.botId === id);
  if (skills === null) return <p className="muted">Carregando…</p>;
  if (!mine.length) return <p className="muted">Este bot ainda não propôs nenhuma skill.</p>;
  return <div className="stack">{mine.map((k) => <SkillCard key={k.id} skill={k} showBot={false} />)}</div>;
}

function AutomationsTab({ id }: { id: string }) {
  const automations = useStore((s) => s.automations);
  const mine = (automations ?? []).filter((a) => a.botId === id);
  if (automations === null) return <p className="muted">Carregando…</p>;
  if (!mine.length) return <p className="muted">Nenhuma automação. Peça ao arquiteto para criar uma.</p>;
  return <div className="stack">{mine.map((a) => <AutomationRow key={a.id} a={a} showBot={false} />)}</div>;
}
