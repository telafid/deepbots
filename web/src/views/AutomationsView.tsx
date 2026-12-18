import { AutomationRow } from "../components/AutomationRow.tsx";
import { useStore } from "../store/store.ts";
import { ViewFrame } from "./ViewFrame.tsx";

export function AutomationsView() {
  const automations = useStore((s) => s.automations);
  const events = (automations ?? []).filter((a) => a.schedule?.kind === "event");
  const timed = (automations ?? []).filter((a) => a.schedule?.kind !== "event");

  return (
    <ViewFrame title="Automações" sub="Execuções por horário e por evento. O arquiteto cria; você acompanha aqui.">
      {automations === null ? (
        <p className="muted">Carregando…</p>
      ) : automations.length === 0 ? (
        <div className="empty">
          <h2>Nenhuma automação</h2>
          <p>Peça ao arquiteto: “rode o bot de PRs todo dia às 9h” ou “rode quando o CI chamar o webhook”.</p>
        </div>
      ) : (
        <>
          {events.length > 0 && (
            <>
              <h2 className="section-h">Por evento</h2>
              <div className="stack">{events.map((a) => <AutomationRow key={a.id} a={a} />)}</div>
            </>
          )}
          {timed.length > 0 && (
            <>
              <h2 className="section-h">Por horário</h2>
              <div className="stack">{timed.map((a) => <AutomationRow key={a.id} a={a} />)}</div>
            </>
          )}
        </>
      )}
    </ViewFrame>
  );
}
