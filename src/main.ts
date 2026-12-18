import { mkdirSync } from "node:fs";
import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { buildApp, type ApiApp } from "./api/server.ts";
import { registerArchitect } from "./architect/agent.ts";
import { openBackend, type Backend } from "./backend/backend.ts";
import { staticSecrets, storeSecrets, type FactoryDeps } from "./bots/factory.ts";
import { createModel } from "./bots/model.ts";
import { sweepInterruptedRuns } from "./bots/recovery.ts";
import { BotRunner } from "./bots/runner.ts";
import { databaseSecrets, oauthKeySecrets, loadConfig, loadDotEnv, runtimeEnv, type Config } from "./config/env.ts";
import { HostExecutor } from "./host/actions.ts";
import { mountHostedMcp } from "./mcp/hosted.ts";
import { maskSecrets } from "./policy/mask.ts";
import { SecretCache } from "./policy/secret-cache.ts";
import { DockerSandboxProvider } from "./sandbox/provider.ts";
import { Scheduler, wireAutomationOutcomes } from "./scheduler/scheduler.ts";
import type { Store } from "./store/port.ts";
import { startTelemetry, type Telemetry } from "./telemetry/otel.ts";
import type { SpanExporter } from "@opentelemetry/sdk-trace";

export const MCP_HOST = "127.0.0.1";
export const COMMAND_TIMEOUT_SEC = 120;
export const MAINTENANCE_INTERVAL_MS = 5 * 60_000;
export const IDLE_SANDBOX_MS = 30 * 60_000;
/** Grace for open connections (SSE, slow requests) before shutdown cuts them. */
export const SHUTDOWN_GRACE_MS = 1_000;
/** How often the masking cache reloads the secrets the store cites. */
export const SECRET_REFRESH_MS = 30_000;

/**
 * The values `console.error` masks. Before the config exists: none. Once it does: the database
 * passwords and the API token. Once the cache exists: the cache.
 */
let errorSecrets: () => string[] = () => [];

/**
 * What `main` does when the backend loses the process lock: exit 1 at once, with no drain. Another
 * replica may already hold the lock, so this one must not accept or finish runs; the boot sweep of
 * the next process closes the runs left open (the crash path). The backend has already logged the
 * masked cause.
 */
export function exitOnLockLost(exit: (code: number) => void = (code) => process.exit(code)): () => void {
  return () => {
    console.error("deepbots: saindo agora, sem drenar as runs; a próxima partida fecha as que ficaram abertas.");
    exit(1);
  };
}

/** An error as one masked line of text, for the console. */
function errorText(err: unknown): string {
  const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
  return maskSecrets(text, errorSecrets()) as string;
}

/** Starts a Hono app on `hostname:port`; resolves once the socket listens. */
export function listen(app: Hono, port: number, hostname: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port, hostname }) as Server;
    server.once("error", reject);
    server.once("listening", () => resolve(server));
  });
}

const close = (s: Server) => new Promise<void>((r) => s.close(() => r()));

export type ComposeOverrides = {
  /** Chat model factory (tests pass a scripted model). Default: the gateway model. */
  model?: FactoryDeps["model"];
  /** Span exporter (tests pass an in-memory one). Default: OTLP/HTTP to `cfg.otlpEndpoint`. */
  exporter?: SpanExporter;
  /** Host executor factory (tests add test-only options). Default: `new HostExecutor(base)`. */
  host?: (base: { store: Store; dataDir: string; env: NodeJS.ProcessEnv; secretCache: SecretCache }) => HostExecutor;
  /** Fetch used by hosted MCP `http` tools. Default: global fetch. */
  mcpFetch?: typeof fetch;
  /** Database backend (tests pass one over their own handle). Default: `openBackend(cfg)`. */
  backend?: Backend;
};

export type Composition = {
  backend: Backend;
  store: Store;
  deps: FactoryDeps;
  runner: BotRunner;
  sandboxes: DockerSandboxProvider;
  telemetry: Telemetry;
  /** Operator API app (`/api/*`). Not listening yet. */
  api: ApiApp;
  /** Hosted MCP app (`/mcp/*`). Must be served on 127.0.0.1 only. Not listening yet. */
  mcp: Hono;
  /** Not started yet. */
  scheduler: Scheduler;
  /** The masking cache, loaded once. Its timer is not started yet. */
  secretCache: SecretCache;
};

/**
 * The process masking cache, loaded once. A failed load writes one masked console line and keeps
 * the previous list (`SecretCache.refresh`). Fails closed: when the first load fails, this throws,
 * so the process never serves traffic with only the static secrets.
 */
export async function openSecretCache(store: Store, cfg: Config, env: NodeJS.ProcessEnv): Promise<SecretCache> {
  let loaded = false;
  const cache: SecretCache = new SecretCache(async () => {
    try {
      const values = await storeSecrets(store, env, cfg.oauthKey);
      loaded = true;
      return values;
    } catch (err) {
      const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
      console.error(`deepbots: secret cache: ${maskSecrets(text, cache.list()) as string}`);
      throw err;
    }
  }, staticSecrets(cfg, env));
  await cache.refresh();
  if (!loaded) throw new Error("O cache de segredos não carregou: o deepbots não inicia sem a máscara completa.");
  return cache;
}

/**
 * Wires every module into one object graph. Opens the backend (unless given) and starts telemetry,
 * but does not listen, start the scheduler or sweep runs: `main` does that, in order. Tests compose
 * with the same function and a few overrides.
 */
export async function compose(cfg: Config, env: NodeJS.ProcessEnv, overrides: ComposeOverrides = {}): Promise<Composition> {
  mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  const backend = overrides.backend ?? await openBackend(cfg);
  const store = backend.store();
  // Loaded before anything can serve a request or start a run; a failed first load stops startup.
  const secretCache = await openSecretCache(store, cfg, env);
  const coordination = backend.coordination();
  const telemetry = startTelemetry({ endpoint: cfg.otlpEndpoint, exporter: overrides.exporter });
  const sandboxes = new DockerSandboxProvider({ socketPath: cfg.dockerSocket, commandTimeoutSec: COMMAND_TIMEOUT_SEC });
  const hostBase = { store, dataDir: cfg.dataDir, env, secretCache };
  const deps: FactoryDeps = {
    store,
    coordination,
    cfg,
    sandboxes,
    host: overrides.host ? overrides.host(hostBase) : new HostExecutor(hostBase),
    model: overrides.model ?? ((override) => createModel(cfg, secretCache, override, env)),
    checkpointer: backend.checkpointer(),
    tracer: telemetry.tracer,
    env,
    mcpBaseUrl: `http://${MCP_HOST}:${cfg.mcpPort}`,
    maxSteps: cfg.maxSteps,
    secretCache,
  };
  // The same deps object: registerArchitect adds to deps.customBuilders, which the runner reads.
  registerArchitect(deps, { architectRequireApproval: cfg.architectRequireApproval, oauthEnabled: cfg.oauthKey !== null });
  const runner = new BotRunner(deps);
  const api = buildApp({ store, runner, apiToken: cfg.apiToken, secretCache, dataDir: cfg.dataDir,
    inbound: { env, coordination, ratePerMin: cfg.hookRatePerMin, trigger: (id, payload, meta, replay) => scheduler.triggerEvent(id, payload, meta, replay) },
    jaegerUrl: env.DEEPBOTS_JAEGER_URL || undefined,
    // Plain http to loopback is a tests-only switch: production OAuth traffic is always https.
    oauth: { key: cfg.oauthKey, publicUrl: cfg.publicUrl, allowLoopbackHttp: false } });
  const mcp = new Hono();
  mountHostedMcp(mcp, {
    store, sandbox: sandboxes, sandboxImage: cfg.sandboxImage, env, secretCache, ...(overrides.mcpFetch ? { fetch: overrides.mcpFetch } : {}),
  });
  const scheduler = new Scheduler({ store, runner, secretCache });
  wireAutomationOutcomes(runner, scheduler);
  return { backend, store, deps, runner, sandboxes, telemetry, api, mcp, scheduler, secretCache };
}

/**
 * Composition root. Order matters: refuse an empty token, sweep interrupted runs and expire old
 * approvals, and only then start the scheduler and the two servers.
 */
export async function main(): Promise<void> {
  loadDotEnv();
  const env = runtimeEnv();
  const cfg = loadConfig(env);
  errorSecrets = () => [cfg.apiToken, ...databaseSecrets(cfg.databaseUrl), ...databaseSecrets(cfg.databaseMigrateUrl), ...oauthKeySecrets(cfg.oauthKey)];
  if (!cfg.apiToken) throw new Error("DEEPBOTS_API_TOKEN is empty: set it in .env before starting deepbots");

  const opened = await openBackend(cfg, { onLockLost: exitOnLockLost() });
  if (!opened.roles.has(cfg.role)) {
    await opened.close();
    throw new Error(`O papel ${cfg.role} não é aceito com o banco ${opened.kind}.`);
  }
  await opened.assertReady();
  const { backend, store, runner, sandboxes, telemetry, api, mcp, scheduler, secretCache } = await compose(cfg, env, { backend: opened });
  errorSecrets = () => secretCache.list();
  secretCache.start(SECRET_REFRESH_MS);

  const swept = await sweepInterruptedRuns(store);
  const expired = await runner.expireApprovals();
  await scheduler.settleOrphans(); // automation runs whose waiting bot run was just swept or expired
  if (swept || expired) console.log(`deepbots: ${swept} run(s) interrompida(s), ${expired} aprovação(ões) expirada(s)`);

  const servers: Server[] = [];
  // MCP first: bots reach their tools through it, so it must listen before the API accepts runs.
  servers.push(await listen(mcp, cfg.mcpPort, MCP_HOST));
  servers.push(await listen(api, cfg.apiPort, cfg.apiHost));
  scheduler.start();

  const maintenance = setInterval(() => {
    runner.expireApprovals().catch((err) => console.error(`deepbots: expireApprovals: ${errorText(err)}`));
    sandboxes.stopIdle(IDLE_SANDBOX_MS).catch((err) => console.error(`deepbots: stopIdle: ${errorText(err)}`));
  }, MAINTENANCE_INTERVAL_MS);
  maintenance.unref();

  console.log(`deepbots: API em http://${cfg.apiHost}:${cfg.apiPort}, MCP em http://${MCP_HOST}:${cfg.mcpPort}`);

  let stopping: Promise<void> | undefined;
  const shutdown = (signal: string) => {
    stopping ??= (async () => {
      console.log(`deepbots: ${signal}, encerrando`);
      clearInterval(maintenance);
      secretCache.stop();
      await scheduler.stop();
      // Open SSE streams keep server.close from resolving: end them, then cut what is left.
      api.closeStreams();
      const cut = setTimeout(() => { for (const s of servers) s.closeAllConnections?.(); }, SHUTDOWN_GRACE_MS);
      await Promise.all(servers.map(close));
      clearTimeout(cut);
      await api.drain(); // async runs still write to the db and emit spans

      await telemetry.forceFlush().catch(() => {});
      await telemetry.shutdown().catch(() => {});
      await backend.close();
    })().then(() => process.exit(0), (err) => { console.error(errorText(err)); process.exit(1); });
    return stopping;
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(`deepbots: ${errorText(err)}`);
    process.exit(1);
  });
}
