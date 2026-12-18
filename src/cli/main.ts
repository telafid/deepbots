import { pathToFileURL } from "node:url";
import { Agent, fetch as undiciFetch } from "undici";
import { databaseSecrets, loadCliConfig, loadConfig, loadDotEnv, type Config } from "../config/env.ts";
import { parseCapability } from "../policy/capabilities.ts";
import { maskSecrets } from "../policy/mask.ts";
import { migratePostgres } from "../store/postgres/migrate.ts";

export type CliIo = {
  url: string;
  token: string;
  fetch: typeof fetch;
  out: (s: string) => void;
  err: (s: string) => void;
  /** Loads the server config, for the local commands (`db migrate`). */
  config?: () => Config;
};

const USAGE = `Uso: deepbots <comando> [argumentos]

Comandos:
  architect "<mensagem>" [--thread <id>]   conversa com o arquiteto
  bots                                      lista os bots
  bot <id>                                  mostra um bot e os grants dele
  run <id> "<mensagem>" [--isolated]        executa um bot
  approvals                                 lista as aprovações pendentes
  approve <id>                              aprova um pedido
  reject <id>                               recusa um pedido
  audit [--bot <id>] [--limit <n>]          mostra a auditoria (mais recente primeiro)
  automations                               lista as automações
  deny <capacidade>                         nega uma capacidade para todos os bots
  secret-scope <NOME> <escopo>              libera um segredo para host.git:<padrão>, mcp:<serverId> ou hook:<automationId>
  simulate <id> <tool|capacidade> [--add <cap>] [--remove <cap>]
                                            simula a política de um bot sem gravar nada
  skills [--pending] [--bot <id>]            lista as skills propostas pelos bots
  skill-approve <id>                        ativa uma skill pendente
  skill-reject <id>                         recusa uma skill pendente
  db migrate                                aplica as migrações do Postgres (roda local, sem a API)

Ambiente: DEEPBOTS_URL (padrão http://localhost:<DEEPBOTS_API_PORT>) e DEEPBOTS_API_TOKEN.
O db migrate lê DEEPBOTS_DATABASE_URL e DEEPBOTS_DATABASE_MIGRATE_URL.`;

type Request = { method: "GET" | "POST"; path: string; body?: unknown };

/** Splits `--flag value` and `--switch` options from positional arguments. */
function parseArgs(args: string[]): { pos: string[]; opts: Map<string, string | true> } {
  const pos: string[] = [];
  const opts = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--") && a !== "--isolated") { opts.set(a.slice(2), next); i++; }
    else opts.set(a.slice(2), true);
  }
  return { pos, opts };
}

const enc = encodeURIComponent;

function toRequest(argv: string[]): Request | undefined {
  const [cmd, ...rest] = argv;
  const { pos, opts } = parseArgs(rest);
  const str = (k: string) => (typeof opts.get(k) === "string" ? (opts.get(k) as string) : undefined);
  switch (cmd) {
    case "architect":
      if (!pos[0]) return undefined;
      return { method: "POST", path: "/api/architect/chat", body: { message: pos[0], ...(str("thread") ? { threadId: str("thread") } : {}) } };
    case "bots": return { method: "GET", path: "/api/bots" };
    case "bot": return pos[0] ? { method: "GET", path: `/api/bots/${enc(pos[0])}` } : undefined;
    case "run":
      if (!pos[0] || !pos[1]) return undefined;
      return { method: "POST", path: `/api/bots/${enc(pos[0])}/run`, body: { message: pos[1], ...(opts.has("isolated") ? { session: "isolated" } : {}) } };
    case "approvals": return { method: "GET", path: "/api/approvals" };
    case "approve":
    case "reject":
      return pos[0] ? { method: "POST", path: `/api/approvals/${enc(pos[0])}`, body: { decision: cmd } } : undefined;
    case "audit": {
      const q = new URLSearchParams();
      if (str("bot")) q.set("botId", str("bot")!);
      if (str("limit")) q.set("limit", str("limit")!);
      const qs = q.toString();
      return { method: "GET", path: `/api/audit${qs ? `?${qs}` : ""}` };
    }
    case "automations": return { method: "GET", path: "/api/automations" };
    case "deny": return pos[0] ? { method: "POST", path: "/api/policy/deny", body: { capability: pos[0] } } : undefined;
    case "secret-scope":
      return pos[0] && pos[1] ? { method: "POST", path: `/api/secrets/${enc(pos[0])}/scopes`, body: { scope: pos[1] } } : undefined;
    case "simulate": {
      if (!pos[0] || !pos[1]) return undefined;
      // --add and --remove repeat (parseArgs keeps only the last value) and accept comma lists.
      const many = (flag: string) => rest.flatMap((a, i) => (a === flag && rest[i + 1] ? rest[i + 1]!.split(",") : []))
        .map((x) => x.trim()).filter(Boolean);
      const add = many("--add");
      const remove = many("--remove");
      let isCap = true;
      try { parseCapability(pos[1]); } catch { isCap = false; }
      return {
        method: "POST", path: "/api/policy/simulate",
        body: { botId: pos[0], ...(isCap ? { capability: pos[1] } : { tool: pos[1] }), ...(add.length ? { add } : {}), ...(remove.length ? { remove } : {}) },
      };
    }
    // --- skills (item 3) ---
    case "skills": {
      const q = new URLSearchParams();
      if (opts.has("pending")) q.set("status", "pending");
      if (str("bot")) q.set("botId", str("bot")!);
      const qs = q.toString();
      return { method: "GET", path: `/api/skills${qs ? `?${qs}` : ""}` };
    }
    case "skill-approve":
    case "skill-reject":
      return pos[0] ? { method: "POST", path: `/api/skills/${enc(pos[0])}`, body: { decision: cmd === "skill-approve" ? "approve" : "reject" } } : undefined;
    default: return undefined;
  }
}

/**
 * `deepbots db migrate`: applies the Postgres migrations as the owner role and grants the tables to
 * the application role, which is the user of `DEEPBOTS_DATABASE_URL`. Never echoes a url.
 */
async function dbMigrate(cfg: Config): Promise<string> {
  const url = cfg.databaseUrl;
  if (url === "" || url.startsWith("sqlite:")) return "Com SQLite, a migração roda na partida do deepbots. Nada a fazer.";
  if (!/^postgres(ql)?:\/\//.test(url)) throw new Error("DEEPBOTS_DATABASE_URL não reconhecida: use sqlite:<caminho> ou postgres://…");
  if (!cfg.databaseMigrateUrl) throw new Error("Defina DEEPBOTS_DATABASE_MIGRATE_URL com o papel dono do esquema.");
  let role = "";
  try {
    role = decodeURIComponent(new URL(url).username);
  } catch { /* reported below */ }
  if (!role) throw new Error("A DEEPBOTS_DATABASE_URL não tem usuário: ele é o papel da aplicação que recebe os direitos.");
  await migratePostgres(cfg.databaseMigrateUrl, role);
  return `Migrações aplicadas. O papel ${role} recebeu os direitos da aplicação.`;
}

/** Runs one CLI command against the operator API (or locally, for `db`). Returns the exit code. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  if (argv[0] === "db") {
    if (argv[1] !== "migrate" || argv.length > 2 || !io.config) { io.err(USAGE); return 1; }
    let cfg: Config;
    try {
      cfg = io.config();
    } catch (err) {
      io.err(`Erro: ${(err as Error).message}`);
      return 1;
    }
    try {
      io.out(await dbMigrate(cfg));
      return 0;
    } catch (err) {
      const secrets = [...databaseSecrets(cfg.databaseUrl), ...databaseSecrets(cfg.databaseMigrateUrl)];
      io.err(`Erro: ${maskSecrets((err as Error)?.message ?? String(err), secrets) as string}`);
      return 1;
    }
  }
  const req = toRequest(argv);
  if (!req) { io.err(USAGE); return 1; }
  if (!io.token) { io.err("Erro: defina DEEPBOTS_API_TOKEN."); return 1; }
  let res: Response;
  try {
    res = await io.fetch(`${io.url}${req.path}`, {
      method: req.method,
      headers: { Authorization: `Bearer ${io.token}`, ...(req.body ? { "Content-Type": "application/json" } : {}) },
      ...(req.body ? { body: JSON.stringify(req.body) } : {}),
    });
  } catch (err) {
    const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
    const detail = cause ? ` (${cause.code ?? cause.message})` : "";
    io.err(`Erro: não consegui falar com a API em ${io.url}: ${(err as Error)?.message ?? err}${detail}`);
    return 1;
  }
  const text = await res.text();
  let data: unknown = text;
  try { data = JSON.parse(text); } catch { /* not JSON: print as is */ }
  if (!res.ok) {
    const msg = (data as { error?: unknown })?.error ?? text;
    io.err(`Erro ${res.status}: ${typeof msg === "string" ? msg : JSON.stringify(msg)}`);
    return 1;
  }
  // `/api/audit` answers `{ entries, head }`; the head is for live readers, not the operator.
  if (argv[0] === "audit" && data && typeof data === "object" && "entries" in data) data = (data as { entries: unknown }).entries;
  io.out(typeof data === "string" ? data : JSON.stringify(data, null, 2));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  loadDotEnv();
  const cfg = loadCliConfig();
  const code = await runCli(process.argv.slice(2), {
    // A run or an architect turn can take many minutes. The default fetch of Node stops waiting
    // for the response headers after 300 s, so the CLI uses a dispatcher with no such limit.
    ...cfg,
    config: () => loadConfig(),
    fetch: ((url, init) => undiciFetch(url as string, { ...(init as object), dispatcher: new Agent({ headersTimeout: 0, bodyTimeout: 0 }) })) as typeof fetch,
    out: (s) => console.log(s), err: (s) => console.error(s),
  });
  process.exitCode = code;
}
