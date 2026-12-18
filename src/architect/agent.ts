import { readFileSync } from "node:fs";
import { isGraphInterrupt } from "@langchain/langgraph";
import { createPatchToolCallsMiddleware } from "deepagents";
import { createAgent, createMiddleware, humanInTheLoopMiddleware, ToolMessage, type AgentMiddleware } from "langchain";
import type { Config } from "../config/env.ts";
import { DEFAULT_MAX_STEPS, globalSecrets, type BotAgent, type FactoryDeps } from "../bots/factory.ts";
import { BotRunner, type Initiator } from "../bots/runner.ts";
import { listExternalServerTools } from "../mcp/client.ts";
import { policyMiddleware } from "../policy/middleware.ts";
import { APPROVAL_GATED, ARCHITECT_ID, architectTools } from "./tools.ts";

export { APPROVAL_GATED, ARCHITECT_ID } from "./tools.ts";

const PROMPT = readFileSync(new URL("./prompt.md", import.meta.url), "utf8");

export type ArchitectConfig = Pick<Config, "architectRequireApproval"> & {
  /** Lets `connect_mcp_server` accept `http://127.0.0.1` (tests only). */
  allowLocalHttpMcp?: boolean;
  /** True when DEEPBOTS_OAUTH_KEY is set. */
  oauthEnabled: boolean;
  /** Suffix of new bot ids (tests inject a fixed one). */
  idSuffix?: () => string;
  now?: () => number;
};

export type ArchitectRunContext = { runId: string; initiator: Initiator };

const rootMessage = (err: unknown): string => {
  let e: any = err;
  while (e?.name === "MiddlewareError" && e.cause) e = e.cause;
  return e?.message ?? String(e);
};

/**
 * Turns a throw from an architect tool (validation, store constraint) into a tool error the
 * model can read, so a bad request never fails the whole run. Sits outside the policy layer,
 * which has already audited the error.
 */
const toolErrors = createMiddleware({
  name: "ArchitectToolErrors",
  wrapToolCall: async (req, handler) => {
    try {
      return await handler(req);
    } catch (err) {
      if (isGraphInterrupt(err)) throw err;
      return new ToolMessage({
        content: `Error: ${rootMessage(err)}`, tool_call_id: req.toolCall.id ?? "", name: req.toolCall.name, status: "error",
      });
    }
  },
});

/**
 * The architect: a plain `createAgent` holding only the control-plane tools. When
 * `architectRequireApproval` is set, every tool in `APPROVAL_GATED` waits for a human decision
 * before its body runs. The policy layer audits every call with `actor: architect`.
 */
export function buildArchitect(
  deps: FactoryDeps,
  cfg: ArchitectConfig,
  ctx: ArchitectRunContext = { runId: "", initiator: "manual" },
): BotAgent {
  const tools = architectTools({
    store: deps.store,
    dataDir: deps.cfg.dataDir,
    runner: new BotRunner(deps),
    runId: ctx.runId,
    initiator: ctx.initiator,
    requireApproval: cfg.architectRequireApproval,
    allowLocalHttpMcp: cfg.allowLocalHttpMcp,
    oauthEnabled: cfg.oauthEnabled,
    idSuffix: cfg.idSuffix,
    now: cfg.now,
    refreshSecrets: () => deps.secretCache.refresh(),
    listExternalTools: (serverId, botId) => listExternalServerTools({
      store: deps.store, serverId, botId, env: deps.env, secretCache: deps.secretCache,
      oauthKey: deps.cfg.oauthKey, publicUrl: deps.cfg.publicUrl,
      mcpBaseUrl: deps.mcpBaseUrl ?? `http://127.0.0.1:${deps.cfg.mcpPort}`,
      allowInsecureLoopback: cfg.allowLocalHttpMcp,
    }),
  });
  const middleware: AgentMiddleware[] = [createPatchToolCallsMiddleware() as AgentMiddleware, toolErrors as AgentMiddleware];
  if (cfg.architectRequireApproval) {
    const interruptOn = Object.fromEntries(APPROVAL_GATED.map((t) => [t, true]));
    middleware.push(humanInTheLoopMiddleware({ interruptOn }) as unknown as AgentMiddleware);
  }
  middleware.push(policyMiddleware({
    store: deps.store,
    botId: ARCHITECT_ID,
    runId: () => ctx.runId,
    initiator: ctx.initiator,
    allowed: new Set(tools.map((t) => t.name)),
    secrets: () => globalSecrets(deps),
    tracer: deps.tracer,
    actor: "architect",
  }));

  return createAgent({
    name: ARCHITECT_ID,
    model: deps.model(),
    systemPrompt: PROMPT,
    tools,
    middleware,
    checkpointer: deps.checkpointer,
  } as any).withConfig({ recursionLimit: (deps.maxSteps ?? DEFAULT_MAX_STEPS) * 2 }) as BotAgent;
}

/** Registers the architect under the reserved id `architect`, so `BotRunner` runs it like a bot. */
export function registerArchitect(deps: FactoryDeps, cfg: ArchitectConfig): void {
  deps.customBuilders ??= new Map();
  deps.customBuilders.set(ARCHITECT_ID, async (ctx) => ({
    agent: buildArchitect(deps, cfg, { runId: ctx.runId, initiator: ctx.initiator as Initiator }),
    close: async () => {},
  }));
}
