import { formatAgo } from "./format.ts";
import type { Run } from "./types.ts";
import type { Live } from "../store/store.ts";

export type Tone = "run" | "wait" | "fail" | "idle";

export type AgentStatus = { tone: Tone; label: string; tool?: string };

export const TONE_LABEL: Record<Tone, string> = {
  run: "trabalhando", wait: "esperando aprovação", fail: "último run com erro", idle: "parado",
};

export function agentStatus(run: Run | undefined, live: Live | undefined, hasApproval: boolean, now: number): AgentStatus {
  if (hasApproval || run?.status === "waiting_approval") return { tone: "wait", label: "esperando aprovação" };
  if (run?.status === "running") {
    if (live?.tool) return { tone: "run", label: "executando", tool: live.tool };
    return { tone: "run", label: "pensando…" };
  }
  const since = run?.finishedAt ?? live?.lastTs ?? run?.startedAt;
  if (run?.status === "error") return { tone: "fail", label: since ? `falhou ${formatAgo(since, now)}` : "falhou" };
  if (!since) return { tone: "idle", label: "sem execuções" };
  const ago = formatAgo(since, now);
  return { tone: "idle", label: ago === "agora" ? "parado agora" : `parado ${ago}` };
}
