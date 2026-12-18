import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { composeForTest, ModelRouter } from "../helpers/e2e.ts";

/**
 * Acceptance 7b: spans reach the compose collector over OTLP/HTTP and land in
 * `data/otel/traces.jsonl` (the collector's file exporter, mounted from the repo). Runs only when
 * the collector answers; the test never starts `docker compose` itself.
 */

const ENDPOINT = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "http://localhost:4318").replace(/\/+$/, "");
const TRACES = resolve(import.meta.dirname, "../../data/otel/traces.jsonl");

async function collectorAnswers(): Promise<boolean> {
  try {
    await fetch(`${ENDPOINT}/v1/traces`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(1000),
    });
    return true;
  } catch {
    return false;
  }
}

type OtlpSpan = { name: string; attributes?: Array<{ key: string; value: { stringValue?: string } }> };
const attr = (s: OtlpSpan, key: string) => s.attributes?.find((a) => a.key === key)?.value.stringValue;

/** Spans of `runId` in the collector's JSON lines file. */
function spansOf(runId: string): OtlpSpan[] {
  if (!existsSync(TRACES)) return [];
  const out: OtlpSpan[] = [];
  for (const line of readFileSync(TRACES, "utf8").split("\n")) {
    if (!line.includes(runId)) continue;
    let doc: any;
    try { doc = JSON.parse(line); } catch { continue; }
    for (const rs of doc.resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) for (const s of ss.spans ?? []) {
      if (attr(s, "deepbots.run_id") === runId) out.push(s);
    }
  }
  return out;
}

const up = await collectorAnswers();
if (!up) console.warn(`[e2e] OTLP suite skipped: no collector at ${ENDPOINT} (run \`docker compose up -d\`)`);

describe.runIf(up)("acceptance 7b: spans exported to the compose collector", () => {
  const models = new ModelRouter();
  let c: Awaited<ReturnType<typeof composeForTest>> | undefined;

  afterAll(async () => {
    await c?.telemetry.shutdown();
    await c?.store.close();
  });

  it("writes invoke_agent, chat and execute_tool spans with bot.id to data/otel/traces.jsonl", async () => {
    c = await composeForTest({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT }, overrides: { model: models.factory } });
    const bot = await c.store.bots.create({ name: "otlp-bot", purpose: "p", systemPrompt: "s", model: "otlp" });
    await c.store.grants.add(bot.id, ["todo"], "test");
    models.next("otlp", [
      { toolCalls: [{ name: "write_todos", args: { todos: [{ content: "export", status: "pending" }] } }] },
      { text: "done" },
    ]);
    const out = await c.runner.run(bot.id, { message: "x", initiator: "manual" });
    expect(out.status).toBe("ok");
    await c.telemetry.forceFlush();

    const want = (spans: OtlpSpan[]) => {
      const names = spans.map((s) => s.name);
      return names.some((n) => n.startsWith("invoke_agent ")) && names.some((n) => n.startsWith("chat ")) && names.includes("execute_tool write_todos");
    };
    let spans: OtlpSpan[] = [];
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      spans = spansOf(out.runId);
      if (want(spans)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(want(spans), `spans found: ${spans.map((s) => s.name).join(", ")}`).toBe(true);
    for (const s of spans) expect(attr(s, "bot.id"), s.name).toBe(bot.id);
  }, 40_000);
});
