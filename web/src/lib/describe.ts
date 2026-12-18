/** Operator-facing (pt-BR) text for API values: audit kinds, policy rules, schedules, capabilities. */
import type { AuditEntry, Schedule } from "./types.ts";

export type Tone = "wait" | "fail" | "ok" | "idle";

export function describeEntry(e: AuditEntry): { label: string; tone: Tone } {
  switch (e.kind) {
    case "run_start": return { label: "começou", tone: "idle" };
    case "run_end":
      if (e.decision === "ok") return { label: "terminou", tone: "ok" };
      if (e.decision === "waiting_approval") return { label: "espera aprovação", tone: "wait" };
      if (e.decision === "expired") return { label: "expirou", tone: "fail" };
      return { label: "falhou", tone: "fail" };
    case "tool_call": return { label: "chamou", tone: "idle" };
    case "tool_result": return e.decision === "error" ? { label: "erro em", tone: "fail" } : { label: "resultado de", tone: "idle" };
    case "tool_denied": return { label: "negada", tone: "fail" };
    case "approval":
      if (e.decision === "requested") return { label: "pede aprovação", tone: "wait" };
      if (e.decision === "approve") return { label: "aprovada", tone: "ok" };
      if (e.decision === "reject") return { label: "recusada", tone: "fail" };
      return { label: "aprovação expirou", tone: "fail" };
    case "grant": return { label: "recebeu o grant", tone: "idle" };
    case "revoke": return { label: "perdeu o grant", tone: "idle" };
    case "host_action": return { label: "ação no host", tone: "idle" };
    case "automation_skip": return { label: "automação pulada", tone: "idle" };
    case "automation_error": return { label: "automação falhou", tone: "fail" };
    case "automation_disabled": return { label: "automação desligada", tone: "wait" };
    case "automation_delivery":
      if (e.decision === "suppressed") return { label: "NO_REPLY: entrega suprimida", tone: "idle" };
      if (e.decision === "failed") return { label: "entrega falhou", tone: "fail" };
      return { label: "entregou o resultado", tone: "ok" };
    case "memory_append": return e.decision === "ok" ? { label: "anotou na memória", tone: "idle" } : { label: "memória recusada", tone: "fail" };
    case "skill_proposed": return { label: "propôs uma skill", tone: "wait" };
    case "skill_decided": return e.decision === "approve" || e.decision === "active"
      ? { label: "skill ativada", tone: "ok" } : { label: "skill recusada", tone: "idle" };
    case "event_received": return { label: "evento recebido", tone: "idle" };
    case "event_rejected": return { label: "evento recusado", tone: "fail" };
    default: return { label: e.kind, tone: "idle" };
  }
}

/** Why the simulator allowed or denied, in operator words. */
export function ruleText(rule: string | null): string {
  if (!rule) return "O grant libera.";
  if (rule.startsWith("global_deny:")) return `A negação global ${rule.slice("global_deny:".length)} vence o grant.`;
  switch (rule) {
    case "not_granted": return "Nenhum grant do bot libera isto.";
    case "fs.write_requires_fs.read": return "fs.write só vale junto com fs.read.";
    case "narrowed_by_toolsAllow": return "O toolsAllow da automação tira isto.";
    case "no_subagents_declared": return "O bot não declara subagentes, então task não existe.";
    case "subagents_not_covered": return "Um subagente pede uma capacidade fora do grant. O bot não roda assim.";
    case "approval_required": return "Liberado, mas cada chamada espera aprovação humana.";
    case "not_granted_to_subagent": return "O subagente não recebeu essa capacidade.";
    default: return rule;
  }
}

const DUR = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });

export function scheduleText(s: Schedule | undefined): string {
  if (!s) return "sem horário";
  switch (s.kind) {
    case "at": return `uma vez, ${new Date(s.at).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" })}`;
    case "every": {
      const m = s.everyMs / 60_000;
      return m < 60 ? `a cada ${DUR.format(m)} min` : m < 1440 ? `a cada ${DUR.format(m / 60)} h` : `a cada ${DUR.format(m / 1440)} dias`;
    }
    case "cron": return `cron ${s.expr}${s.tz ? ` (${s.tz})` : ""}`;
    case "event": return "por evento (webhook assinado)";
    default: return "horário desconhecido";
  }
}

/** One line on what a grant means. */
export function capabilityText(cap: string): { group: string; text: string } {
  const [kind, ...rest] = cap.split(":");
  const arg = rest.join(":");
  switch (kind) {
    case "fs.read": return { group: "Arquivos", text: "ler o workspace" };
    case "fs.write": return { group: "Arquivos", text: "escrever no workspace" };
    case "shell": return { group: "Sandbox", text: "rodar comandos no sandbox sem rede" };
    case "todo": return { group: "Sandbox", text: "lista de tarefas" };
    case "subagents": return { group: "Sandbox", text: "delegar a subagentes" };
    case "memory": return { group: "Memória e skills", text: "ler e anotar a memória do bot" };
    case "skills": return { group: "Memória e skills", text: "usar e propor skills" };
    case "browser": return { group: "Navegador", text: `abrir ${arg || "*"} no Chromium do host` };
    case "approval": return { group: "Aprovação humana", text: `${arg} espera aprovação` };
    case "host.git": return { group: "Rede pelo host", text: `git ${arg}` };
    case "mcp": return { group: "Ferramentas MCP", text: arg };
    default: return { group: "Outros", text: cap };
  }
}
