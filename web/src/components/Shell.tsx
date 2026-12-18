import { useEffect, useState } from "react";
import { FEED_LAG_TEXT } from "../lib/feedLag.ts";
import { boot, setDrawer, useStore } from "../store/store.ts";
import { ActivityView } from "../views/ActivityView.tsx";
import { ApprovalsView } from "../views/ApprovalsView.tsx";
import { AutomationsView } from "../views/AutomationsView.tsx";
import { ConnectionsView } from "../views/ConnectionsView.tsx";
import { PolicyView } from "../views/PolicyView.tsx";
import { SkillsView } from "../views/SkillsView.tsx";
import { AgentList } from "./AgentList.tsx";
import { BotDrawer } from "./BotDrawer.tsx";
import { ChatPane } from "./ChatPane.tsx";
import { Icon } from "./Icon.tsx";
import { NavRail } from "./NavRail.tsx";

export function Shell() {
  const bootState = useStore((s) => s.boot);
  const bootError = useStore((s) => s.bootError);
  const view = useStore((s) => s.view);
  const drawer = useStore((s) => s.drawer && s.view === "chat");
  const feedLag = useStore((s) => s.feedLag);
  const [listOpen, setListOpen] = useState(false);
  const [listHidden, setListHidden] = useState(false);

  useEffect(() => {
    void boot();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setListOpen(false);
        setDrawer(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (bootState === "error") {
    return (
      <main className="token-screen">
        <div className="token-card">
          <h1>Não consegui carregar o console</h1>
          <p className="muted">{bootError}</p>
          <button type="button" className="btn btn-primary" onClick={() => boot()}>
            <Icon name="refresh" size={14} /> Tentar de novo
          </button>
        </div>
      </main>
    );
  }

  const cls = ["shell", listOpen && "list-open", listHidden && "list-hidden", drawer && "drawer-open", `view-${view}`]
    .filter(Boolean).join(" ");

  return (
    <div className={cls}>
      <NavRail onNavigate={() => setListOpen(false)} />
      {view === "chat" && <AgentList onPick={() => setListOpen(false)} />}
      <main className="main">
        {feedLag !== "ok" && <p className="feed-lag" role="status">{FEED_LAG_TEXT[feedLag]}</p>}
        {view === "chat" && (
          <ChatPane
            onOpenList={() => setListOpen(true)}
            listHidden={listHidden}
            onToggleList={() => setListHidden((v) => !v)}
          />
        )}
        {view === "approvals" && <ApprovalsView />}
        {view === "skills" && <SkillsView />}
        {view === "automations" && <AutomationsView />}
        {view === "connections" && <ConnectionsView />}
        {view === "activity" && <ActivityView />}
        {view === "policy" && <PolicyView />}
      </main>
      {drawer && <BotDrawer />}
      <div className="scrim" aria-hidden="true" onClick={() => { setListOpen(false); setDrawer(false); }} />
    </div>
  );
}
