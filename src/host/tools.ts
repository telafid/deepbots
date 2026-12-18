import { tool, type StructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import type { HostContext, HostExecutor } from "./actions.ts";

export type HostToolContext = HostContext & { botId: string };

/** Model-facing wrappers: each call becomes a serializable HostAction run by the executor. */
export function hostTools(executor: HostExecutor, ctx: () => HostToolContext): StructuredTool[] {
  const run = async (action: Parameters<HostExecutor["run"]>[0]): Promise<string> => {
    const { botId: _botId, ...hostCtx } = ctx();
    const r = await executor.run(action, hostCtx);
    return r.ok ? r.output : `error: ${r.output}`;
  };
  const gitClone = tool(
    async ({ url, dir }) => run({ type: "git_clone", botId: ctx().botId, url, ...(dir ? { dir } : {}) }),
    {
      name: "git_clone",
      description: "Clone an https git repository into the bot workspace (runs on the host; the sandbox has no network).",
      schema: z.object({ url: z.string(), dir: z.string().optional() }),
    },
  );
  const gitPull = tool(
    async ({ dir }) => run({ type: "git_pull", botId: ctx().botId, dir }),
    {
      name: "git_pull",
      description: "Fast-forward pull a repository previously cloned in the bot workspace.",
      schema: z.object({ dir: z.string() }),
    },
  );
  return [gitClone, gitPull] as unknown as StructuredTool[];
}
