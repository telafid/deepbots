import { describe, expect, it } from "vitest";
import { buildConversation } from "./conversation.ts";
import type { AuditEntry } from "./types.ts";

let seq = 0;
const at = (s: number) => new Date(Date.UTC(2026, 11, 16, 12, 0, s)).toISOString();
const row = (p: Partial<AuditEntry> & Pick<AuditEntry, "kind">): AuditEntry => ({
  seq: ++seq, ts: at(seq), botId: "b1", runId: "r1", actor: "bot", initiator: "manual", ...p,
});
const usage = (o: Partial<Record<string, unknown>> = {}) => ({
  inputTokens: 1000, outputTokens: 200, costUsd: 0.002, llmCalls: 2, toolCalls: 1, durationMs: 4000, model: "m", ...o,
});

describe("buildConversation", () => {
  it("ignores the architect's grant rows that carry this bot's id", () => {
    const turns = buildConversation([row({ seq: 1, kind: "grant", runId: "arch-run", actor: "architect", tool: "grant" })]);
    expect(turns).toEqual([]);
  });

  it("builds a finished run from rows in any order", () => {
    seq = 0;
    const rows = [
      row({ kind: "run_start", args: { message: "oi" } }),
      row({ kind: "tool_call", tool: "execute", args: { cmd: "ls" } }),
      row({ kind: "tool_result", tool: "execute", decision: "ok", reason: "a.txt" }),
      row({ kind: "tool_denied", tool: "http_get", args: { url: "x" }, reason: "not granted" }),
      row({ kind: "run_end", decision: "ok", reason: "pronto", args: usage() }),
      row({ kind: "grant", runId: null }),
    ];
    const [t, ...rest] = buildConversation([...rows].reverse());
    expect(rest).toHaveLength(0);
    expect(t).toMatchObject({ runId: "r1", message: "oi", status: "ok", reply: "pronto" });
    expect(t.tools.map((s) => [s.tool, s.state, s.result])).toEqual([
      ["execute", "ok", "a.txt"],
      ["http_get", "denied", "not granted"],
    ]);
    expect(t.usage?.inputTokens).toBe(1000);
  });

  it("follows an approval: waits, then resumes and sums segments", () => {
    seq = 0;
    const waiting = [
      row({ kind: "run_start", args: { message: "deploy" } }),
      row({ kind: "approval", tool: "git_push", args: { ref: "main" }, decision: "requested", reason: "ap1" }),
      row({ kind: "run_end", decision: "waiting_approval", reason: "ap1", args: usage({ costUsd: null }) }),
    ];
    const [w] = buildConversation(waiting);
    expect(w).toMatchObject({ status: "waiting_approval", approvalId: "ap1", approvalTool: "git_push" });

    const resumed = [
      ...waiting,
      row({ kind: "approval", tool: "git_push", decision: "approve", reason: "by operator", actor: "operator" }),
      row({ kind: "run_start", args: { threadId: "t" } }),
      row({ kind: "run_end", decision: "ok", reason: "feito", args: usage({ costUsd: 0.001, durationMs: 1000 }) }),
    ];
    const [t] = buildConversation(resumed);
    expect(t).toMatchObject({ message: "deploy", status: "ok", reply: "feito", approvalId: undefined });
    expect(t.decisions.map((d) => d.decision)).toEqual(["approve"]);
    expect(t.usage).toMatchObject({ inputTokens: 2000, durationMs: 5000, costUsd: 0.001 });
    expect(t.segmentStartedAt).toBe(at(5));
  });

  it("keeps an in-flight run running with an open tool", () => {
    seq = 0;
    const [t] = buildConversation([
      row({ kind: "run_start", args: { message: "vai" } }),
      row({ kind: "tool_call", tool: "git_clone", args: {} }),
    ]);
    expect(t.status).toBe("running");
    expect(t.tools[0]?.state).toBe("running");
    expect(t.endedAt).toBeUndefined();
  });

  it("tolerates a run truncated before its run_start and an error end", () => {
    seq = 0;
    const [t] = buildConversation([
      row({ kind: "tool_result", tool: "execute", decision: "error", reason: "exit 1" }),
      row({ kind: "run_end", decision: "error", reason: "boom" }),
    ]);
    expect(t.message).toBeUndefined();
    expect(t).toMatchObject({ status: "error", error: "boom" });
    expect(t.tools[0]).toMatchObject({ state: "error", result: "exit 1" });
    expect(t.usage).toBeUndefined();
  });

  it("marks scheduled runs and closes tools left open by a failed run", () => {
    seq = 0;
    const [t] = buildConversation([
      row({ kind: "run_start", initiator: "scheduled", actor: "scheduler", args: { message: "revise os PRs" } }),
      row({ kind: "tool_call", tool: "git_clone", initiator: "scheduled" }),
      row({ kind: "run_end", decision: "error", reason: "timeout", initiator: "scheduled" }),
    ]);
    expect(t).toMatchObject({ initiator: "scheduled", message: "revise os PRs", status: "error" });
    expect(t.tools[0]?.state).toBe("error");
  });

  it("marks a connect_mcp_server result that asks for an OAuth login", () => {
    seq = 0;
    const reason = JSON.stringify({ serverId: "s1", kind: "external", auth: "oauth", status: "login_required", scope: "global" });
    const [t] = buildConversation([
      row({ kind: "run_start", args: { message: "conecte o Linear" } }),
      row({ kind: "tool_call", tool: "connect_mcp_server", args: {} }),
      row({ kind: "tool_result", tool: "connect_mcp_server", decision: "ok", reason }),
    ]);
    expect(t.tools[0]?.oauthServerId).toBe("s1");
  });

  it("leaves a connect_mcp_server result that is not JSON unmarked", () => {
    seq = 0;
    const [t] = buildConversation([
      row({ kind: "tool_result", tool: "connect_mcp_server", decision: "error", reason: "servidor não encontrado" }),
    ]);
    expect(t.tools[0]?.oauthServerId).toBeUndefined();
  });
});
