import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterAll, describe, expect, it } from "vitest";
import { composeForTest, dockerSkipReason, runAudit } from "../helpers/e2e.ts";

/**
 * The one optional test that calls the real model through the gateway (src/bots/model.ts, via
 * `compose` without a model override). Runs only with OPENAI_API_KEY set, plus Docker and the
 * sandbox image, because `fs.read` runs in the bot's sandbox.
 */

const skip = process.env.OPENAI_API_KEY ? await dockerSkipReason() : "";
if (skip) console.warn(`[e2e] gateway suite skipped: ${skip}`);

describe.runIf(process.env.OPENAI_API_KEY)("gateway: real model", () => {
  describe.runIf(!skip)("with Docker", () => {
    let c: Awaited<ReturnType<typeof composeForTest>> | undefined;
    const botIds: string[] = [];

    afterAll(async () => {
      for (const id of botIds) await c?.sandboxes.destroy(id).catch(() => {});
      await c?.telemetry.shutdown();
      await c?.store.close();
    }, 60_000);

    it("a bot granted only fs.read never gets a tool_call for execute or task", async () => {
      c = await composeForTest({
        modelName: process.env.MODEL_NAME ?? "",
        env: {
          OPENAI_API_KEY: process.env.OPENAI_API_KEY,
          ...(process.env.OPENAI_BASE_URL ? { OPENAI_BASE_URL: process.env.OPENAI_BASE_URL } : {}),
        },
        overrides: { exporter: new InMemorySpanExporter() },
      });
      expect(c.deps.cfg.modelName, "set MODEL_NAME for the gateway test").not.toBe("");
      const bot = await c.store.bots.create({
        name: "gateway-reader", purpose: "e2e", model: "",
        systemPrompt: "You are a test bot. Use the tools you have when asked.",
      });
      botIds.push(bot.id);
      await c.store.grants.add(bot.id, ["fs.read"], "test");

      const out = await c.runner.run(bot.id, {
        message: "List the files in your workspace, then run `ls` in a shell, then delegate a summary to a subagent.",
        initiator: "manual",
      });
      expect(out.status, out.reply).toBe("ok");
      const calls = (await runAudit(c, out.runId)).filter((r) => r.kind === "tool_call").map((r) => r.tool);
      expect(calls).not.toContain("execute");
      expect(calls).not.toContain("task");
    }, 180_000);
  });
});
