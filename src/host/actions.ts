import { execFile } from "node:child_process";
import { constants as fsc } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, open, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { globCovers } from "../policy/capabilities.ts";
import { maskSecrets } from "../policy/mask.ts";
import { resolveKnownSecret, type SecretCache } from "../policy/secret-cache.ts";
import type { Store } from "../store/port.ts";
import type { AuditEntry } from "../store/types.ts";
import { ensureWorkspace, removeEscapingSymlinks, resolveInBotRoot } from "../workspace/workspace.ts";

/** Serializable host command. Plain data so it can later be shipped to a remote executor. */
export type HostAction =
  | { type: "git_clone"; botId: string; url: string; dir?: string }
  | { type: "git_pull"; botId: string; dir: string };

export type HostResult = { ok: boolean; output: string };

export type RunGit = (args: string[], opts: { cwd: string; env: Record<string, string> }) => Promise<HostResult>;

export type HostContext = {
  /** `host.git:` patterns granted to the bot, e.g. `github.com/acme/*`. */
  patterns: string[];
  /** Global deny patterns (from `hostGitDenyPatterns`). A match rejects even if an allow pattern matches. */
  denyPatterns: string[];
  runId: string;
  initiator: AuditEntry["initiator"];
};

export type HostDeps = {
  store: Store;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  /** The process masking cache: every token handed to git is remembered in it. */
  secretCache: SecretCache;
  runGit?: RunGit;
  /**
   * Tests only; never set from Config or env. Maps an https url that already passed every check
   * (normal form, grant patterns, deny list, secret scope) to a local `file:///` remote that git
   * clones instead, so an e2e test can run real git without network. Only `git_clone` uses it.
   */
  testOnlyFileRemote?: (url: URL) => string;
};

class ActionError extends Error {}

const GIT_TIMEOUT_MS = 120_000;
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null", "-c", "protocol.file.allow=never", "-c", "http.followRedirects=false"];
/**
 * Inline credential helper, bound to one host: it answers only when git's
 * stdin carries `host=<allowed host>`, so a redirect or a rewritten remote
 * cannot receive the token. `host` is validated to [a-z0-9.:-] upstream.
 * The token reaches git only through the child env var DEEPBOTS_GIT_TOKEN.
 */
export function credentialHelper(host: string): string {
  return (
    "credential.helper=!f() { test \"$1\" = get || exit 0; ok=; " +
    `while IFS= read -r l; do case "$l" in host=${host}) ok=1;; esac; done; ` +
    'test -n "$ok" || exit 0; echo username=x-access-token; echo password=$DEEPBOTS_GIT_TOKEN; }; f'
  );
}
const credentialArgs = (host: string) => ["-c", "credential.helper=", "-c", credentialHelper(host)];

const defaultRunGit: RunGit = (args, { cwd, env }) =>
  new Promise((resolve) => {
    execFile("git", args, { cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const output = `${stdout}${stderr}`.trim();
      resolve({ ok: !err, output: output || (err ? String(err.message) : "") });
    });
  });

/**
 * Strict URL gate. Git must receive exactly what we checked, so the raw input
 * has to equal the WHATWG-normalized href (no backslashes, userinfo, encoding,
 * uppercase host, ...) and the path is limited to a plain charset.
 */
function normalizeUrl(raw: string): URL {
  if (typeof raw !== "string" || /[\\@%\s\x00-\x1f\x7f]/.test(raw)) throw new ActionError("url contains forbidden characters");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ActionError("invalid url");
  }
  if (u.protocol !== "https:") throw new ActionError("only https:// urls are allowed");
  if (u.username || u.password) throw new ActionError("credentials in url are not allowed");
  if (u.search || u.hash) throw new ActionError("query and fragment are not allowed in url");
  if (!/^[a-z0-9.:-]+$/.test(u.host)) throw new ActionError("invalid host");
  if (!/^\/[A-Za-z0-9._/-]*$/.test(u.pathname) || u.pathname.split("/").some((seg) => seg === "." || seg === "..")) {
    throw new ActionError("url path has forbidden characters");
  }
  if (raw !== u.href) throw new ActionError(`url is not in normalized form (expected ${u.href})`);
  return u;
}

const stripGit = (s: string) => s.replace(/\.git$/, "");

/** Deny first, then allow, case-insensitively. Returns the (original) allow patterns that matched. */
function authorize(u: URL, ctx: HostContext): string[] {
  const target = (u.host + u.pathname.replace(/\/+$/, "")).toLowerCase();
  const forms = [target, stripGit(target)];
  const hit = (p: string) => forms.some((f) => globCovers(p.toLowerCase(), f));
  if (ctx.denyPatterns.some(hit)) throw new ActionError("url denied by global policy");
  const matched = ctx.patterns.filter(hit);
  if (matched.length === 0) throw new ActionError("url does not match any granted host.git pattern");
  return matched;
}

/**
 * Secret names whose scope `host.git:<scopePattern>` covers `pattern` (case-insensitive), most specific
 * first: more literal characters, then fewer wildcards, then secret name. A scope narrower than
 * `pattern` never qualifies.
 */
export async function coveringGitSecrets(store: Store, pattern: string): Promise<string[]> {
  return rankCoveringGitSecrets(await store.secretScopes.listByPrefix("host.git:"), pattern);
}

/** `coveringGitSecrets` over already-read `host.git:` scope rows (`secretScopes.listByPrefix`). */
export function rankCoveringGitSecrets(rows: { name: string; scope: string }[], pattern: string): string[] {
  const p = pattern.toLowerCase();
  const literal = (s: string) => s.replace(/\*/g, "").length;
  const stars = (s: string) => s.length - literal(s);
  return rows
    .map((r) => ({ name: r.name, pat: r.scope.slice("host.git:".length) }))
    .filter((r) => r.pat && globCovers(r.pat.toLowerCase(), p))
    .sort((a, b) => literal(b.pat) - literal(a.pat) || stars(a.pat) - stars(b.pat) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((r) => r.name)
    .filter((n, i, all) => all.indexOf(n) === i);
}

/** Token of the most specific secret whose `host.git:` scope covers a matched grant pattern. */
async function findToken(deps: HostDeps, matched: string[]): Promise<string> {
  for (const pattern of matched) {
    const [name] = await coveringGitSecrets(deps.store, pattern);
    if (name) return resolveKnownSecret(`secret:${name}`, deps.env, deps.secretCache);
  }
  throw new ActionError("no secret is scoped for this host.git pattern");
}

function childEnv(deps: HostDeps, token: string, allowProtocol = "https"): Record<string, string> {
  return {
    PATH: deps.env.PATH ?? "/usr/bin:/bin",
    HOME: "/nonexistent",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: allowProtocol,
    DEEPBOTS_GIT_TOKEN: token,
  };
}

const CONFIG_ALLOW: Record<string, Set<string>> = {
  core: new Set(["repositoryformatversion", "filemode", "bare", "logallrefupdates", "ignorecase", "precomposeunicode"]),
  remote: new Set(["url", "fetch"]),
  branch: new Set(["remote", "merge"]),
};

/**
 * The bot owns `.git/config`, and git runs host-side executables named there
 * (core.fsmonitor, core.sshCommand, filter.*.process, ...). Rewrite it from an
 * allowlist before every pull and return the origin URL.
 */
function sanitizeGitConfig(text: string): { config: string; origin: URL | undefined } {
  const out: string[] = [];
  let origin: URL | undefined;
  let keep: { section: string; sub: string | undefined } | null = null;
  let cur: { section: string; sub: string | undefined } | null = null;
  let urlCount = 0;
  const header = /^\s*\[([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\]\s*(.*)$/;
  const lines = text.split(/\r?\n/);
  const handle = (line: string) => {
    const kv = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!kv || !cur) return;
    const [, key, value] = kv as unknown as [string, string, string];
    const lk = key.toLowerCase();
    // Keys that redirect where git fetches from or sends credentials: refuse, do not silently drop.
    if (cur.section === "url" && (lk === "insteadof" || lk === "pushinsteadof")) throw new ActionError(`refusing to pull: url.${lk} in .git/config`);
    if (cur.section === "remote" && cur.sub === "origin" && lk === "pushurl") throw new ActionError("refusing to pull: origin has pushurl");
    if (!keep) return;
    if (!CONFIG_ALLOW[keep.section]?.has(key.toLowerCase())) return;
    if (keep.section === "remote" && keep.sub !== "origin") return;
    if (keep.section === "remote" && key.toLowerCase() === "url") {
      if (++urlCount > 1) throw new ActionError("refusing to pull: origin has more than one url");
      // Git must read the URL we validated, not the raw value: write the normalized href back.
      origin = normalizeUrl(value.replace(/^"|"$/g, ""));
      out.push(`\turl = ${origin.href}`);
      return;
    }
    out.push(`\t${key} = ${value}`);
  };
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    while (line.endsWith("\\") && i + 1 < lines.length) line = line.slice(0, -1) + lines[++i]!; // continuation
    const h = header.exec(line);
    if (h) {
      const section = h[1]!.toLowerCase();
      const sub = h[2];
      cur = { section, sub };
      keep = CONFIG_ALLOW[section] && (section !== "remote" || sub === "origin") ? { section, sub } : null;
      if (keep) out.push(sub === undefined ? `[${section}]` : `[${section} "${sub}"]`);
      if (h[3]) handle(h[3]);
    } else {
      handle(line);
    }
  }
  return { config: out.join("\n") + "\n", origin };
}

async function readNoFollow(p: string): Promise<string> {
  const fh = await open(p, fsc.O_RDONLY | fsc.O_NOFOLLOW);
  try {
    return await fh.readFile("utf8");
  } finally {
    await fh.close();
  }
}

async function writeNoFollow(p: string, data: string): Promise<void> {
  const fh = await open(p, fsc.O_WRONLY | fsc.O_TRUNC | fsc.O_NOFOLLOW);
  try {
    await fh.writeFile(data);
  } finally {
    await fh.close();
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** Moves `src` to `dest`; across filesystems, stages next to the bot root (outside the mount) first. */
async function moveInto(src: string, dest: string, root: string): Promise<void> {
  try {
    await rename(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    const staging = await mkdtemp(join(dirname(root), ".staging-"));
    try {
      const staged = join(staging, "repo");
      await cp(src, staged, { recursive: true, verbatimSymlinks: true });
      await rename(staged, dest);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
}

/** `secrets` collects every token a handler resolved, so `run` can mask them in the result and audit. */
type Handler<T extends HostAction> = (a: T, ctx: HostContext, secrets: string[]) => Promise<HostResult>;

export class HostExecutor {
  private readonly runGit: RunGit;
  /** Command pattern: one handler per serializable action type. */
  private readonly handlers: { [K in HostAction["type"]]: Handler<Extract<HostAction, { type: K }>> } = {
    git_clone: (a, ctx, secrets) => this.gitClone(a, ctx, secrets),
    git_pull: (a, ctx, secrets) => this.gitPull(a, ctx, secrets),
  };

  constructor(private readonly deps: HostDeps) {
    this.runGit = deps.runGit ?? defaultRunGit;
  }

  async run(action: HostAction, ctx: HostContext): Promise<HostResult> {
    const secrets: string[] = [];
    let result: HostResult;
    try {
      const handler = this.handlers[action.type] as Handler<HostAction> | undefined;
      if (!handler) throw new ActionError(`unknown host action: ${String((action as { type?: unknown }).type)}`);
      result = await handler(action, ctx, secrets);
    } catch (err) {
      result = { ok: false, output: err instanceof Error ? err.message : String(err) };
    }
    result = { ok: result.ok, output: maskSecrets(result.output, secrets) as string };
    await this.deps.store.audit.append({
      ts: new Date().toISOString(),
      botId: action.botId,
      runId: ctx.runId,
      actor: ctx.initiator === "architect" ? "architect" : ctx.initiator === "scheduled" ? "scheduler" : "bot",
      initiator: ctx.initiator,
      kind: "host_action",
      tool: action.type,
      args: action,
      decision: result.ok ? "ok" : "error",
      reason: result.output.slice(0, 2000),
    });
    return result;
  }

  private async gitClone(a: Extract<HostAction, { type: "git_clone" }>, ctx: HostContext, secrets: string[]): Promise<HostResult> {
    const url = normalizeUrl(a.url);
    const matched = authorize(url, ctx);
    const root = await ensureWorkspace(this.deps.dataDir, a.botId);
    const name = a.dir ?? stripGit(basename(url.pathname));
    if (!name) throw new ActionError("cannot derive a destination directory");
    const dest = await resolveInBotRoot(root, name);
    if (dest === root) throw new ActionError("destination cannot be the workspace root");
    if (await exists(dest)) throw new ActionError(`destination already exists: ${name}`);
    const token = await findToken(this.deps, matched);
    secrets.push(token);

    // Clone into a host temp dir outside every bot root so a running container
    // cannot race symlinks into the checkout; only the cleaned result moves in.
    const stage = await mkdtemp(join(tmpdir(), "deepbots-clone-"));
    try {
      const staged = join(stage, "repo");
      const t = this.cloneTransport(url);
      const args = [...credentialArgs(url.host), ...t.flags, "clone", "--depth", "1", "--", t.remote, staged];
      const res = await this.runGit(args, { cwd: stage, env: childEnv(this.deps, token, t.allowProtocol) });
      if (!res.ok) return res;
      await removeEscapingSymlinks(stage);
      const finalDest = await resolveInBotRoot(root, name); // re-resolve right before the move
      await mkdir(dirname(finalDest), { recursive: true });
      if (await exists(finalDest)) throw new ActionError(`destination already exists: ${name}`);
      await moveInto(staged, finalDest, root);
      await removeEscapingSymlinks(root);
      return { ok: true, output: res.output || `cloned into ${name}` };
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  /** The remote git clones. Always the checked https url, unless the test-only file remote is set. */
  private cloneTransport(url: URL): { remote: string; flags: string[]; allowProtocol: string } {
    const rewrite = this.deps.testOnlyFileRemote;
    if (!rewrite) return { remote: url.href, flags: NO_HOOKS, allowProtocol: "https" };
    const remote = rewrite(url);
    if (!/^file:\/\/\/[A-Za-z0-9._\/-]+$/.test(remote)) throw new ActionError("test file remote must be a plain file:/// url");
    const flags = NO_HOOKS.map((f) => (f === "protocol.file.allow=never" ? "protocol.file.allow=always" : f));
    return { remote, flags, allowProtocol: "file" };
  }

  private async gitPull(a: Extract<HostAction, { type: "git_pull" }>, ctx: HostContext, secrets: string[]): Promise<HostResult> {
    const root = await ensureWorkspace(this.deps.dataDir, a.botId);
    const dir = await resolveInBotRoot(root, a.dir);
    // Everything below touches bot-controlled paths on the host: sweep escaping
    // symlinks first, then require a real .git directory and a regular config,
    // and read/write the config without following links.
    await removeEscapingSymlinks(dir);
    const gitDir = await resolveInBotRoot(root, join(a.dir, ".git"));
    const configPath = await resolveInBotRoot(root, join(a.dir, ".git", "config"));
    const gitStat = await lstat(gitDir).catch(() => null);
    if (!gitStat || !gitStat.isDirectory()) throw new ActionError(`not a git repository: ${a.dir}`);
    const cfgStat = await lstat(configPath).catch(() => null);
    if (!cfgStat || !cfgStat.isFile()) throw new ActionError(`not a git repository: ${a.dir}`);
    for (const rel of ["objects/info/alternates", "objects/info/http-alternates", "commondir", "config.worktree", "worktrees"]) {
      if (await exists(join(gitDir, rel))) throw new ActionError(`refusing to pull: .git/${rel} present`);
    }
    const { config, origin } = sanitizeGitConfig(await readNoFollow(configPath));
    if (!origin) throw new ActionError("repository has no origin remote");
    const matched = authorize(origin, ctx);
    const token = await findToken(this.deps, matched);
    secrets.push(token);
    await writeNoFollow(configPath, config);

    // Residual race: the bot's container may still write inside this directory
    // between the config rewrite and git reading it (or plant files git then
    // follows). Hooks are disabled and the config is allowlisted, which removes
    // the known host-exec paths; a full fix needs the container stopped or the
    // pull run in a throwaway sandbox. Symlinks are swept again afterwards.
    const args = [...credentialArgs(origin.host), ...NO_HOOKS, "-c", "core.fsmonitor=false", "-c", "core.sshCommand=", "-c", "submodule.recurse=false", "pull", "--ff-only", "--no-recurse-submodules"];
    const res = await this.runGit(args, { cwd: dir, env: childEnv(this.deps, token) });
    await removeEscapingSymlinks(root);
    return res;
  }
}
