import { agentStatus, type AgentStatus } from "./agentStatus.ts";
import { plainText, preview } from "./format.ts";
import type { Agent, Approval, AuditEntry, Run } from "./types.ts";
import type { Live } from "../store/store.ts";

export type AgentSummary = {
  agent: Agent;
  status: AgentStatus;
  approvals: number;
  /** Newest activity of this agent (ISO), if any. */
  lastTs?: string;
  preview: string;
  unread: boolean;
};

/** What the agent list shows for one agent, from state the store already keeps. */
export function summarize(
  agent: Agent, run: Run | undefined, live: Live | undefined, approvals: Approval[], feed: AuditEntry[],
  seen: string | undefined, now: number,
): AgentSummary {
  const mine = approvals.filter((a) => a.botId === agent.id);
  const status = agentStatus(run, live, mine.length > 0, now);
  const lastTs = [run?.finishedAt, run?.startedAt, live?.lastTs].filter(Boolean).sort().at(-1) ?? undefined;
  let text: string;
  if (mine.length) text = `Quer usar ${mine[0]!.tool}`;
  else if (status.tone === "run") text = status.tool ? `Usando ${status.tool}` : "Pensando…";
  else if (run?.status === "error") text = `Falhou: ${preview(run.error ?? "sem mensagem", 80)}`;
  else {
    const end = feed.find((e) => e.botId === agent.id && e.kind === "run_end" && e.decision === "ok" && e.reason);
    text = end ? (end.reason!.trim() === "NO_REPLY" ? "Nada a relatar" : preview(plainText(end.reason!), 90)) : agent.purpose || "Sem conversas ainda";
  }
  return { agent, status, approvals: mine.length, lastTs, preview: text, unread: !!lastTs && (!seen || lastTs > seen) };
}
