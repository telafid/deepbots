import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { ARCHITECT_ID } from "../architect/tools.ts";
import { coveredBy, parseSubagents, resolveGates } from "../bots/factory.ts";
import type { BotRunner } from "../bots/runner.ts";
import { MEMORY_MAX_BYTES, memoryUsedBytes, readMemory } from "../memory/memory.ts";
import { CapabilityError, parseCapability } from "../policy/capabilities.ts";
import { maskSecrets } from "../policy/mask.ts";
import type { SecretCache } from "../policy/secret-cache.ts";
import { simulatePolicy } from "../policy/simulate.ts";
import { NotPendingError, SkillConflictError } from "../store/errors.ts";
import { parseFeedCursor, type Store } from "../store/port.ts";
import { MCP_SERVER_ID, type AuditEntry, type SkillStatus } from "../store/types.ts";
import { mountInboundHooks, type InboundDeps } from "../scheduler/inbound.ts";
import { OAuthStartError, startOAuthLogin, type OAuthLoginDeps } from "../mcp/oauth/login.ts";
import { listMcpServers, mountOAuthRoutes } from "./oauth.ts";

export type ApiRunner = Pick<BotRunner, "run" | "resume">;

export type ApiDeps = {
  store: Store;
  runner: ApiRunner;
  /** Operator token (`DEEPBOTS_API_TOKEN`). Empty is refused. */
  apiToken: string;
  /**
   * The process masking cache: masks every response, is refreshed after a secret scope commits,
   * and is fed by inbound hooks.
   */
  secretCache: SecretCache;
  /** Jaeger UI base URL for the console. Default `http://localhost:16686`. */
  jaegerUrl?: string;
  /** Built console directory. Default `web/dist` under the working directory (the repo root). */
  webDist?: string;
  /** Data directory (`DEEPBOTS_DATA_DIR`), for bot memory. Without it `/api/bots/:id/memory` is 404. */
  dataDir?: string;
  /** Inbound event hooks (`POST /hooks/:automationId`). Absent: the route is not mounted. */
  inbound?: Omit<InboundDeps, "store" | "secrets" | "secretCache">;
  /**
   * OAuth login to external MCP servers. Absent: `/oauth/callback` is not mounted and the `start`
   * route answers as if `DEEPBOTS_OAUTH_KEY` were unset.
   */
  oauth?: Omit<OAuthLoginDeps, "store" | "secretCache">;
};

const SECRET_NAME = /^[A-Z0-9_]+$/;
/** Secret scope of an inbound event hook: `hook:<automationId>`. */
const HOOK_SCOPE = /^hook:[A-Za-z0-9-]{1,64}$/;
const THREAD_SUFFIX = /^[A-Za-z0-9_-]{1,64}$/;
const AUDIT_DEFAULT_LIMIT = 100;
const AUDIT_MAX_LIMIT = 500;
const RUNS_DEFAULT_LIMIT = 50;
const RUNS_MAX_LIMIT = 500;
const SSE_POLL_MS = 500;
const SSE_PAGE = 500;
const SSE_PING_MS = 15_000;
const DRAIN_TIMEOUT_MS = 10_000;

const ARCHITECT = { id: ARCHITECT_ID, name: "Arquiteto", purpose: "Cria e configura bots", systemPrompt: "", model: "", subagents: [] as unknown[], createdAt: "" };

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Constant-time bearer check: both sides are hashed, so the buffers always have equal length. */
function tokenMatches(header: string | undefined, expected: Buffer): boolean {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  return timingSafeEqual(digest(m?.[1] ?? ""), expected) && !!m;
}

const fail = (status: 400 | 404 | 409, message: string): never => {
  throw new HTTPException(status, { message });
};

async function body(c: Context): Promise<Record<string, unknown>> {
  let v: unknown;
  try {
    v = await c.req.json();
  } catch {
    fail(400, "invalid JSON body");
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) fail(400, "body must be a JSON object");
  return v as Record<string, unknown>;
}

const nonEmpty = (v: unknown, field: string): string =>
  typeof v === "string" && v.trim() ? v : fail(400, `${field} must be a non-empty string`);

/** The operator app plus the hooks `main` needs for a clean shutdown. */
export type ApiApp = Hono & {
  /** Ends every open `/api/events` stream (and any opened later). */
  closeStreams(): void;
  /** Waits for the async runs started by this app, up to `timeoutMs` (default 10 s). */
  drain(timeoutMs?: number): Promise<void>;
};

/**
 * Operator HTTP API. Every `/api/*` route needs `Authorization: Bearer <DEEPBOTS_API_TOKEN>`.
 * Responses never carry secret values; errors are `{ error }` with secrets masked.
 * The hosted MCP routes live on a separate app and server (see `src/main.ts`).
 */
export function buildApp(deps: ApiDeps): ApiApp {
  if (!deps.apiToken) throw new Error("DEEPBOTS_API_TOKEN is empty: refusing to start the operator API without a token");
  const { store, runner } = deps;
  const expected = digest(deps.apiToken);
  const secrets = () => deps.secretCache.list();
  const mask = (s: string) => maskSecrets(s, secrets()) as string;
  /** Backstop: audit rows leave the API masked with every known secret, whatever wrote them. */
  const maskRows = (rows: AuditEntry[]): AuditEntry[] => (rows.length ? maskSecrets(rows, secrets()) as AuditEntry[] : rows);
  const streams = new AbortController();
  const inflight = new Set<Promise<void>>();
  /**
   * The runner audits errors inside a run. A rejection means it failed before that (run row or
   * `run_start` write, thread check): close the run here so the 202 runId still gets a `run_end`.
   */
  const recordAsyncFailure = async (botId: string, runId: string, initiator: AuditEntry["initiator"], err: unknown) => {
    try {
      const msg = mask((err as Error)?.message ?? String(err)).slice(0, 2000);
      const draft = { botId, runId, actor: "operator", initiator, kind: "run_end", decision: "error", reason: msg } as const;
      const run = await store.runs.get(runId);
      if (run && run.status !== "running") return; // the runner already settled it, or it is parked for approval
      if (run) {
        // false: someone closed it in between; nothing more to record.
        await store.atomic.finishRun(runId, "error", msg, draft);
      } else {
        // No run row (that write is why it failed): the 202 runId still gets its `run_end`.
        await store.audit.append({ ts: new Date().toISOString(), ...draft });
      }
    } catch { /* the database may be why the run failed; nothing more to record */ }
  };

  /** Starts the run without waiting; `drain` lets shutdown wait for it. */
  const startAsync = (botId: string, input: Parameters<ApiRunner["run"]>[1], c: Context) => {
    const runId = randomUUID();
    const p: Promise<void> = runner.run(botId, { ...input, runId } as Parameters<ApiRunner["run"]>[1])
      .then(() => {}, (err) => recordAsyncFailure(botId, runId, input.initiator, err))
      .finally(() => { inflight.delete(p); });
    inflight.add(p);
    return c.json({ runId, status: "running" }, 202);
  };

  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: mask(err.message) }, err.status);
    return c.json({ error: mask(err?.message || "internal error") }, 500);
  });
  app.use("/api/*", async (c, next) => {
    if (!tokenMatches(c.req.header("authorization"), expected)) return c.json({ error: "unauthorized" }, 401);
    await next();
  });

  app.post("/api/architect/chat", async (c) => {
    const b = await body(c);
    const message = nonEmpty(b.message, "message");
    const suffix = b.threadId === undefined ? "main" : b.threadId;
    if (typeof suffix !== "string" || !THREAD_SUFFIX.test(suffix)) fail(400, "threadId must match [A-Za-z0-9_-]{1,64}");
    const input = { message, threadId: `bot:${ARCHITECT_ID}:${suffix}`, initiator: "manual" as const };
    if (b.async === true) return startAsync(ARCHITECT_ID, input, c);
    return c.json(await runner.run(ARCHITECT_ID, input));
  });

  app.get("/api/bots", async (c) => c.json(await store.bots.list()));

  /** Console list: the architect first, then the bots. */
  app.get("/api/agents", async (c) => c.json([ARCHITECT, ...await store.bots.list()]));

  app.get("/api/bots/:id", async (c) => {
    if (c.req.param("id") === ARCHITECT_ID) return c.json({ bot: ARCHITECT, grants: [] });
    const bot = await store.bots.get(c.req.param("id")) ?? fail(404, "bot not found");
    return c.json({ bot, grants: await store.grants.list(bot.id) });
  });

  app.post("/api/bots/:id/run", async (c) => {
    const b = await body(c);
    const message = nonEmpty(b.message, "message");
    const session = b.session;
    if (session !== undefined && session !== "main" && session !== "isolated") fail(400, "session must be 'main' or 'isolated'");
    const bot = await store.bots.get(c.req.param("id")) ?? fail(404, "bot not found");
    const input = session === undefined
      ? { message, initiator: "manual" as const }
      : { message, session: session as "main" | "isolated", initiator: "manual" as const };
    if (b.async === true) return startAsync(bot.id, input, c);
    return c.json(await runner.run(bot.id, input));
  });

  app.get("/api/runs", async (c) => {
    const raw = Number.parseInt(c.req.query("limit") ?? "", 10);
    const limit = Number.isNaN(raw) ? RUNS_DEFAULT_LIMIT : Math.min(RUNS_MAX_LIMIT, Math.max(1, raw));
    return c.json(await store.runs.list({ botId: c.req.query("botId") || undefined, limit }));
  });

  app.get("/api/config/ui", (c) => c.json({ jaegerUrl: deps.jaegerUrl ?? "http://localhost:16686" }));

  app.get("/api/events", async (c) => {
    // Validated before the stream opens: once it does, the status is already 200.
    const given = c.req.query("after") ?? c.req.header("last-event-id");
    let cursor: string;
    if (given === undefined || given === "") cursor = await store.audit.feedHead();
    else cursor = parseFeedCursor(store.kind, given) ?? fail(400, "cursor inválido");
    return streamSSE(c, async (stream) => {
      let aborted = false;
      stream.onAbort(() => { aborted = true; });
      let lastPing = Date.now();
      while (!aborted && !streams.signal.aborted) {
        const page = await store.audit.feed(cursor, SSE_PAGE);
        const rows = maskRows(page.entries.map((x) => x.entry));
        for (const [i, e] of rows.entries()) {
          await stream.writeSSE({ event: "audit", id: page.entries[i]!.cursor, data: JSON.stringify(e) });
        }
        cursor = page.head;
        if (Date.now() - lastPing >= SSE_PING_MS) {
          await stream.write(": ping\n\n");
          lastPing = Date.now();
        }
        if (page.entries.length < SSE_PAGE) await stream.sleep(SSE_POLL_MS);
      }
    }, async (err, stream) => {
      // One masked line. Closing here also swallows the raw `event: error` hono writes next.
      console.error(`deepbots: o fluxo de eventos parou: ${mask(err.message)}`);
      await stream.close();
    });
  });

  /**
   * How long the feed horizon has been held back: `{ lagMs }` (always 0 with SQLite), or
   * `{ lagMs: null, reason }` when the database role cannot see every writer.
   */
  app.get("/api/events/lag", async (c) => c.json(await store.audit.feedLag()));

  app.get("/api/approvals", async (c) => c.json(await store.approvals.listPending()));

  app.post("/api/approvals/:id", async (c) => {
    const b = await body(c);
    if (b.decision !== "approve" && b.decision !== "reject") fail(400, "decision must be 'approve' or 'reject'");
    const id = c.req.param("id");
    const a = await store.approvals.get(id) ?? fail(404, "approval not found");
    if (a.status !== "pending") fail(409, `approval is ${a.status}, not pending`);
    try {
      const outcome = await runner.resume(id, b.decision as "approve" | "reject", "operator");
      // The expiry sweep won between the check above and the runner's thread lock.
      if (outcome.status === "expired") fail(409, "approval is expired, not pending");
      return c.json(outcome);
    } catch (err) {
      if (err instanceof HTTPException) throw err;
      // Lost a race with another decision or the expiry sweep.
      if (err instanceof NotPendingError) fail(409, "approval is not pending");
      throw err;
    }
  });

  app.get("/api/audit", async (c) => {
    const raw = Number.parseInt(c.req.query("limit") ?? "", 10);
    const limit = Number.isNaN(raw) ? AUDIT_DEFAULT_LIMIT : Math.min(AUDIT_MAX_LIMIT, Math.max(1, raw));
    const botId = c.req.query("botId") || undefined;
    const { entries, head } = await store.audit.recent({ botId, limit });
    return c.json({ entries: maskRows(entries), head });
  });

  app.get("/api/automations", async (c) => c.json(await store.automations.list()));

  // Audit kinds: the union has no policy kind, so a global deny is a `revoke` (it removes the
  // capability from every bot) and a secret scope is a `grant` (it lets a secret reach a scope).
  app.post("/api/policy/deny", async (c) => {
    const b = await body(c);
    const capability = nonEmpty(b.capability, "capability");
    try {
      parseCapability(capability);
    } catch (err) {
      if (err instanceof CapabilityError) fail(400, err.message);
      throw err;
    }
    await store.atomic.addDenyAudited(capability, {
      botId: null, runId: null, actor: "operator", initiator: "manual",
      kind: "revoke", tool: "global_policy.deny", args: { capability },
    });
    return c.json({ denied: capability });
  });

  app.post("/api/secrets/:name/scopes", async (c) => {
    const name = c.req.param("name");
    if (!SECRET_NAME.test(name)) fail(400, "secret name must match [A-Z0-9_]+");
    const scope = nonEmpty((await body(c)).scope, "scope");
    if (scope.startsWith("mcp:")) {
      if (!MCP_SERVER_ID.test(scope.slice("mcp:".length))) fail(400, "scope must be mcp:<serverId>");
    } else {
      let kind: string | undefined;
      try { kind = parseCapability(scope).kind; } catch { /* reported below */ }
      if (kind !== "host.git" && !HOOK_SCOPE.test(scope)) fail(400, "scope must be host.git:<pattern>, mcp:<serverId> or hook:<automationId>");
    }
    await store.atomic.addSecretScopeAudited(name, scope, {
      botId: null, runId: null, actor: "operator", initiator: "manual",
      kind: "grant", tool: "secret_scope", args: { secret: name, scope },
    });
    // The very next response must already mask this secret, not 30 s later.
    await deps.secretCache.refresh();
    return c.json({ secret: name, scope });
  });

  // --- policy simulate ---
  // Read-only: computes what a grant would allow and why a call would be refused. Never writes a
  // grant or an audit row; the what-if (add/remove) changes only a copy.
  app.post("/api/policy/simulate", async (c) => {
    const b = await body(c);
    const botId = typeof b.botId === "string" && b.botId.trim() ? b.botId : fail(400, "botId deve ser um texto não vazio");
    if (botId === ARCHITECT_ID) fail(400, "o arquiteto não tem grant; simule um bot");
    const bot = await store.bots.get(botId) ?? fail(404, "bot não encontrado");
    const capList = (v: unknown, field: string): string[] | undefined => {
      if (v === undefined) return undefined;
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) fail(400, `${field} deve ser uma lista de capacidades`);
      for (const x of v as string[]) {
        try { parseCapability(x); } catch { fail(400, `${field}: capacidade inválida ${JSON.stringify(x)}`); }
      }
      return v as string[];
    };
    const add = capList(b.add, "add");
    const remove = capList(b.remove, "remove");
    const toolsAllow = capList(b.toolsAllow, "toolsAllow");
    if (b.tool !== undefined && b.capability !== undefined) fail(400, "informe tool ou capability, não os dois");
    if (b.tool !== undefined && (typeof b.tool !== "string" || !b.tool.trim())) fail(400, "tool deve ser um texto não vazio");
    let capability: string | undefined;
    if (b.capability !== undefined) {
      if (typeof b.capability !== "string") fail(400, "capability deve ser um texto");
      try { parseCapability(b.capability as string); } catch { fail(400, `capacidade inválida ${JSON.stringify(b.capability)}`); }
      capability = b.capability as string;
    }
    // The policy code reads tool lists synchronously, so load them once up front.
    const mcpTools = new Map<string, string[]>();
    for (const srv of await store.mcpServers.list()) {
      mcpTools.set(srv.id, (await store.mcpTools.list(srv.id)).map((t) => t.name));
    }
    const mcpToolsOf = (serverId: string): string[] => mcpTools.get(serverId) ?? [];
    const declared = parseSubagents(bot.subagents);
    const result = simulatePolicy({
      grant: await store.grants.list(bot.id), globalDeny: await store.globalPolicy.denies(), toolsAllow, mcpToolsOf,
      gatedTools: (g) => resolveGates(g, g.filter((x) => x.startsWith("approval:")).map((x) => x.slice("approval:".length)), mcpToolsOf).gated,
      declaresSubagents: declared.length > 0,
      add, remove, tool: typeof b.tool === "string" ? b.tool.trim() : undefined, capability,
    });
    // The factory refuses to build a bot whose subagents ask for more than the grant: then no run works.
    const problems = result.effective.includes("subagents")
      ? declared.flatMap((s) => s.capabilities.filter((x) => !coveredBy(x, result.grant)).map((x) => `o subagente ${s.name} pede ${x}, fora do grant`))
      : [];
    if (problems.length && result.decision) {
      result.decision = { ...result.decision, decision: "denied", rule: "subagents_not_covered" };
    }
    return c.json(maskSecrets({ botId: bot.id, persisted: false, runnable: problems.length === 0, problems, ...result }, secrets()));
  });

  // --- memory ---
  app.get("/api/bots/:id/memory", async (c) => {
    const bot = await store.bots.get(c.req.param("id")) ?? fail(404, "bot not found");
    if (!deps.dataDir) fail(404, "memory is not configured");
    const content = readMemory(deps.dataDir!, bot.id, secrets());
    return c.json({ botId: bot.id, content, bytes: memoryUsedBytes(deps.dataDir!, bot.id), maxBytes: MEMORY_MAX_BYTES });
  });

  // --- skills (item 3) ---
  // A skill is text a bot proposed. Only this route activates one, with the operator token.
  app.get("/api/skills", async (c) => {
    const status = c.req.query("status") || undefined;
    if (status !== undefined && status !== "pending" && status !== "active" && status !== "rejected") {
      fail(400, "status deve ser 'pending', 'active' ou 'rejected'");
    }
    const rows = await store.skills.list({ status: status as SkillStatus | undefined, botId: c.req.query("botId") || undefined });
    return c.json(rows.length ? maskSecrets(rows, secrets()) : rows);
  });

  app.post("/api/skills/:id", async (c) => {
    const b = await body(c);
    if (b.decision !== "approve" && b.decision !== "reject") fail(400, "decision deve ser 'approve' ou 'reject'");
    const s = await store.skills.get(c.req.param("id")) ?? fail(404, "skill não encontrada");
    if (s.status !== "pending") fail(409, `a skill está ${s.status}, não pendente`);
    try {
      return c.json(maskSecrets(await store.skills.decide(s.id, b.decision as "approve" | "reject", "operator"), secrets()));
    } catch (err) {
      // Lost a race with another decision, or the name clashes with an active skill.
      if (err instanceof SkillConflictError) fail(409, err.message);
      throw err;
    }
  });

  // --- MCP servers and OAuth login ---
  app.get("/api/mcp-servers", async (c) => c.json(maskSecrets(await listMcpServers(store), secrets())));

  const oauth: OAuthLoginDeps = {
    store, secretCache: deps.secretCache, key: null, publicUrl: "", allowLoopbackHttp: false, ...deps.oauth,
  };
  app.post("/api/mcp-servers/:id/oauth/start", async (c) => {
    try {
      return c.json(await startOAuthLogin(oauth, c.req.param("id")));
    } catch (err) {
      if (err instanceof OAuthStartError) fail(err.status, err.message);
      throw err;
    }
  });

  // Outside /api/*: the one-time `state` is the credential. Before the console static files.
  if (deps.oauth) mountOAuthRoutes(app, oauth);

  // --- 5 eventos ---
  // Outside /api/*, so the token middleware above never runs here: the HMAC signature is the only
  // credential. Mounted before the console static files so the catch-all never sees it.
  if (deps.inbound) mountInboundHooks(app, { ...deps.inbound, store, secrets, secretCache: deps.secretCache });

  // Console static files: no token (HTML, JS, CSS only). Unknown non-API GET paths get index.html.
  const dist = resolve(deps.webDist ?? "web/dist");
  const root = deps.webDist ?? "./web/dist";
  // Created on first use: serveStatic warns on a missing root, and a later build should just work.
  let files: ReturnType<typeof serveStatic> | undefined;
  app.use("*", (c, next) =>
    c.req.path.startsWith("/api/") || !existsSync(dist) ? next() : (files ??= serveStatic({ root }))(c, next));
  app.notFound((c) => {
    if (c.req.method !== "GET" || c.req.path.startsWith("/api/")) return c.json({ error: "not found" }, 404);
    const index = resolve(dist, "index.html");
    if (!existsSync(index)) return c.text("Rode pnpm web:build", 404);
    return c.html(readFileSync(index, "utf8"));
  });

  return Object.assign(app, {
    closeStreams: () => streams.abort(),
    drain: async (timeoutMs = DRAIN_TIMEOUT_MS) => {
      if (!inflight.size) return;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((r) => { timer = setTimeout(r, timeoutMs); });
      await Promise.race([Promise.allSettled([...inflight]), timeout]);
      clearTimeout(timer);
    },
  });
}
