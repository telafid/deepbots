import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Docker from "dockerode";
import { loadConfig, resolveDockerSocket, runtimeEnv } from "../../src/config/env.ts";
import { SqliteBackend } from "../../src/backend/sqlite.ts";
import { compose, type ComposeOverrides, type Composition } from "../../src/main.ts";
import type { AuditEntry } from "../../src/store/types.ts";
import { dockerAvailable } from "./docker.ts";
import { ScriptedModel, type ScriptedTurn } from "./scripted-model.ts";

export const SANDBOX_IMAGE = "deepbots-sandbox:dev";

/** A free TCP port on 127.0.0.1 (released before returning). */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

/**
 * Why the Docker e2e suites cannot run, or "" when they can: the engine must answer and the
 * sandbox image must exist.
 */
export async function dockerSkipReason(): Promise<string> {
  if (!(await dockerAvailable())) return "Docker is not available";
  try {
    await new Docker({ socketPath: resolveDockerSocket() }).getImage(SANDBOX_IMAGE).inspect();
    return "";
  } catch {
    return `sandbox image ${SANDBOX_IMAGE} is missing: run \`pnpm sandbox:build\``;
  }
}

/**
 * Scripted models keyed by `bot.model` (the factory calls `deps.model(bot.model)`), so each bot
 * of a test gets its own script. Set the next script with `next(key, turns)` before a run.
 */
export class ModelRouter {
  private readonly models = new Map<string, ScriptedModel>();
  next(key: string, turns: ScriptedTurn[]): ScriptedModel {
    const m = new ScriptedModel(turns);
    this.models.set(key, m);
    return m;
  }
  readonly factory = (override?: string): ScriptedModel => {
    const m = this.models.get(override ?? "");
    if (!m) throw new Error(`no scripted model for ${JSON.stringify(override)}`);
    return m;
  };
}

export type TestComposition = Composition & { dataDir: string; mcpPort: number; env: NodeJS.ProcessEnv };

/**
 * The real composition on a temp data dir, with test overrides. Unless `overrides.backend` is
 * given, it opens a SQLite backend on the data dir.
 */
export async function composeForTest(opts: {
  env?: NodeJS.ProcessEnv;
  overrides?: ComposeOverrides;
  modelName?: string;
} = {}): Promise<TestComposition> {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbots-e2e-"));
  const mcpPort = await freePort();
  const env: NodeJS.ProcessEnv = {
    DEEPBOTS_DATA_DIR: dataDir,
    DEEPBOTS_API_TOKEN: "e2e-operator-token",
    DEEPBOTS_MCP_PORT: String(mcpPort),
    MODEL_NAME: opts.modelName ?? "scripted",
    // Same socket as dockerSkipReason(), which resolves it from the process env.
    ...(runtimeEnv().DOCKER_HOST ? { DOCKER_HOST: runtimeEnv().DOCKER_HOST } : {}),
    ...opts.env,
  };
  const cfg = loadConfig(env);
  const backend = opts.overrides?.backend ?? SqliteBackend.open(cfg.dbPath, cfg);
  return { ...await compose(cfg, env, { ...opts.overrides, backend }), dataDir, mcpPort, env };
}

/** Audit rows of one run, oldest first. */
export async function runAudit(c: TestComposition, runId: string): Promise<AuditEntry[]> {
  return (await c.store.audit.list({ limit: 500 })).filter((r) => r.runId === runId).reverse();
}

/** The tool_result reasons of one run, in call order. */
export async function toolResults(c: TestComposition, runId: string): Promise<string[]> {
  return (await runAudit(c, runId)).filter((r) => r.kind === "tool_result").map((r) => r.reason ?? "");
}
