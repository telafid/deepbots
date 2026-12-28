import { existsSync, mkdirSync, rmSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { HostExecutor, type RunGit } from "../src/host/actions.ts";
import { hostTools } from "../src/host/tools.ts";
import { memStore, testSecretCache } from "./helpers/store.ts";
import { ensureWorkspace } from "../src/workspace/workspace.ts";

const TOKEN = "ghp_supersecrettoken123";
const PATTERNS = ["github.com/acme/*"];
const ctx = { patterns: PATTERNS, denyPatterns: [] as string[], runId: "run-1", initiator: "manual" as const };

type Call = { args: string[]; cwd: string; env: Record<string, string> };

async function setup(opts: { configUrl?: string; extraConfig?: string; output?: string } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbots-host-"));
  const { store } = memStore();
  await store.secretScopes.add("GH_TOKEN", "host.git:github.com/acme/*");
  const calls: Call[] = [];
  const runGit: RunGit = async (args, o) => {
    calls.push({ args, cwd: o.cwd, env: o.env });
    if (args.includes("clone")) {
      const dest = args[args.length - 1]!;
      mkdirSync(join(dest, ".git"), { recursive: true });
      writeFileSync(join(dest, ".git", "config"), `[remote "origin"]\n\turl = ${opts.configUrl ?? args[args.length - 2]}\n${opts.extraConfig ?? ""}`);
      writeFileSync(join(dest, "README.md"), "hi");
      symlinkSync("/etc/passwd", join(dest, "evil"));
    }
    return { ok: true, output: opts.output ?? `cloned using ${o.env.DEEPBOTS_GIT_TOKEN}` };
  };
  const executor = new HostExecutor({ secretCache: testSecretCache(), store, dataDir, env: { GH_TOKEN: TOKEN, PATH: "/usr/bin" }, runGit });
  return { dataDir, store, calls, executor };
}

describe("HostExecutor git_clone", () => {
  let s: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => { s = await setup(); });

  it("rejects a URL outside the patterns and never runs git", async () => {
    const r = await s.executor.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/other/repo" }, ctx);
    expect(r.ok).toBe(false);
    expect(s.calls).toHaveLength(0);
    expect((await s.store.audit.list())[0]!.kind).toBe("host_action");
  });

  it("rejects non-https URLs and URLs with embedded credentials", async () => {
    for (const url of ["http://github.com/acme/a", "git@github.com:acme/a.git", `https://x:${TOKEN}@github.com/acme/a`]) {
      const r = await s.executor.run({ type: "git_clone", botId: "bot-a", url }, ctx);
      expect(r.ok, url).toBe(false);
    }
    expect(s.calls).toHaveLength(0);
  });

  it("deny patterns win over allowed patterns", async () => {
    const r = await s.executor.run(
      { type: "git_clone", botId: "bot-a", url: "https://github.com/acme/secret-repo" },
      { ...ctx, denyPatterns: ["github.com/acme/secret-*"] },
    );
    expect(r.ok).toBe(false);
    expect(s.calls).toHaveLength(0);
  });

  it("fails when no secret is scoped for the matching pattern", async () => {
    const { store } = memStore();
    const ex = new HostExecutor({ secretCache: testSecretCache(), store, dataDir: s.dataDir, env: {}, runGit: async () => ({ ok: true, output: "" }) });
    const r = await ex.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/a" }, ctx);
    expect(r.ok).toBe(false);
  });

  it("clones with the token only in the child env, lands inside the bot root, audits masked", async () => {
    const r = await s.executor.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/repo.git", dir: "repo" }, ctx);
    expect(r.ok).toBe(true);
    const call = s.calls[0]!;
    expect(call.env.DEEPBOTS_GIT_TOKEN).toBe(TOKEN);
    expect(JSON.stringify(call.args)).not.toContain(TOKEN);
    expect(call.args.slice(0, 3)).toEqual(["-c", "credential.helper=", "-c"]);
    expect(call.args[3]).toContain("$DEEPBOTS_GIT_TOKEN");
    expect(call.args).toContain("core.hooksPath=/dev/null");
    expect(call.args).toContain("protocol.file.allow=never");
    expect(call.args).toContain("clone");
    expect(call.args).toContain("--depth");

    const root = await ensureWorkspace(s.dataDir, "bot-a");
    expect(existsSync(join(root, "repo", "README.md"))).toBe(true);
    expect(readFileSync(join(root, "repo", ".git", "config"), "utf8")).not.toContain(TOKEN);
    // clone staged outside every bot root
    expect(call.args[call.args.length - 1]!.startsWith(root)).toBe(false);
    // escaping symlink removed
    expect(() => lstatSync(join(root, "repo", "evil"))).toThrow();

    expect(r.output).not.toContain(TOKEN);
    const rows = await s.store.audit.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe("host_action");
    expect(JSON.stringify(rows[0])).not.toContain(TOKEN);
    expect(JSON.stringify(rows[0])).toContain("***");
  });

  it("defaults the destination to the repo name", async () => {
    const r = await s.executor.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/my-repo.git" }, ctx);
    expect(r.ok).toBe(true);
    const root = await ensureWorkspace(s.dataDir, "bot-a");
    expect(existsSync(join(root, "my-repo", ".git"))).toBe(true);
  });

  it("rejects dir escaping the bot root", async () => {
    for (const dir of ["../x", "/etc/x", "/workspace/../../x"]) {
      const r = await s.executor.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/a", dir }, ctx);
      expect(r.ok, dir).toBe(false);
    }
    expect(s.calls).toHaveLength(0);
  });

  it("fails when the destination already exists", async () => {
    const root = await ensureWorkspace(s.dataDir, "bot-a");
    mkdirSync(join(root, "repo"));
    const r = await s.executor.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/a", dir: "repo" }, ctx);
    expect(r.ok).toBe(false);
  });

  it("rejects an invalid bot id", async () => {
    const r = await s.executor.run({ type: "git_clone", botId: "../x", url: "https://github.com/acme/a" }, ctx);
    expect(r.ok).toBe(false);
  });
});

describe("host.git token lookup by covering scope", () => {
  const narrowCtx = { ...ctx, patterns: ["github.com/acme/repo"] }; // pattern narrowed by toolsAllow (R8)

  it("uses the secret whose scope covers a narrowed pattern", async () => {
    const s = await setup(); // GH_TOKEN scoped on host.git:github.com/acme/*
    const r = await s.executor.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/repo" }, narrowCtx);
    expect(r.ok, r.output).toBe(true);
    expect(s.calls[0]!.env.DEEPBOTS_GIT_TOKEN).toBe(TOKEN);
  });

  it("prefers the most specific covering scope, then name order", async () => {
    const s = await setup();
    await s.store.secretScopes.add("A_WIDE", "host.git:github.com/*");
    await s.store.secretScopes.add("Z_EXACT", "host.git:github.com/acme/repo");
    await s.store.secretScopes.add("B_EXACT", "host.git:github.com/acme/repo");
    const ex = new HostExecutor({ secretCache: testSecretCache(),
      store: s.store, dataDir: s.dataDir, env: { GH_TOKEN: TOKEN, A_WIDE: "wide", Z_EXACT: "zexact", B_EXACT: "bexact" },
      runGit: async (_a, o) => { s.calls.push({ args: _a, cwd: o.cwd, env: o.env }); return { ok: false, output: "stop" }; },
    });
    await ex.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/repo" }, narrowCtx);
    expect(s.calls.at(-1)!.env.DEEPBOTS_GIT_TOKEN).toBe("bexact");
  });

  it("never uses a secret scoped narrower than the matched pattern", async () => {
    const { store } = memStore();
    await store.secretScopes.add("NARROW", "host.git:github.com/acme/repo");
    const calls: string[][] = [];
    const ex = new HostExecutor({ secretCache: testSecretCache(), store, dataDir: mkdtempSync(join(tmpdir(), "deepbots-host-")), env: { NARROW: "n" }, runGit: async (a) => { calls.push(a); return { ok: true, output: "" }; } });
    const r = await ex.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/other" }, ctx);
    expect(r.ok).toBe(false);
    expect(r.output).toContain("no secret is scoped");
    expect(calls).toHaveLength(0);
  });
});

describe("HostExecutor git_pull", () => {
  it("pulls with cwd = resolved dir, hooks disabled, token only in env", async () => {
    const s = await setup();
    await s.executor.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/repo", dir: "repo" }, ctx);
    s.calls.length = 0;
    const r = await s.executor.run({ type: "git_pull", botId: "bot-a", dir: "repo" }, ctx);
    expect(r.ok).toBe(true);
    const root = await ensureWorkspace(s.dataDir, "bot-a");
    const call = s.calls[0]!;
    expect(call.cwd).toBe(join(root, "repo"));
    expect(call.args).toContain("pull");
    expect(call.args).toContain("core.hooksPath=/dev/null");
    expect(call.env.DEEPBOTS_GIT_TOKEN).toBe(TOKEN);
    expect(JSON.stringify(call.args)).not.toContain(TOKEN);
    expect(JSON.stringify(await s.store.audit.list())).not.toContain(TOKEN);
  });

  it("rejects dir escaping the bot root", async () => {
    const s = await setup();
    const r = await s.executor.run({ type: "git_pull", botId: "bot-a", dir: "../x" }, ctx);
    expect(r.ok).toBe(false);
    expect(s.calls).toHaveLength(0);
  });

  it("refuses to pull when the bot rewrote origin to a disallowed host", async () => {
    const s = await setup();
    await s.executor.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/repo", dir: "repo" }, ctx);
    const root = await ensureWorkspace(s.dataDir, "bot-a");
    writeFileSync(join(root, "repo", ".git", "config"), `[remote "origin"]\n\turl = https://evil.example/x/y\n`);
    s.calls.length = 0;
    const r = await s.executor.run({ type: "git_pull", botId: "bot-a", dir: "repo" }, ctx);
    expect(r.ok).toBe(false);
    expect(s.calls).toHaveLength(0);
  });

  it("strips executable config keys from .git/config before pulling", async () => {
    const s = await setup();
    await s.executor.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/repo", dir: "repo" }, ctx);
    const root = await ensureWorkspace(s.dataDir, "bot-a");
    const cfg = join(root, "repo", ".git", "config");
    writeFileSync(cfg, `[core]\n\tfsmonitor = /tmp/pwn\n\tsshCommand = /tmp/pwn\n[remote "origin"]\n\turl = https://github.com/acme/repo\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[filter "x"]\n\tprocess = /tmp/pwn\n`);
    const r = await s.executor.run({ type: "git_pull", botId: "bot-a", dir: "repo" }, ctx);
    expect(r.ok).toBe(true);
    const after = readFileSync(cfg, "utf8");
    expect(after).not.toContain("pwn");
    expect(after).toContain("https://github.com/acme/repo");
  });

  it("removes escaping symlinks after pull", async () => {
    const s = await setup();
    await s.executor.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/repo", dir: "repo" }, ctx);
    const root = await ensureWorkspace(s.dataDir, "bot-a");
    const runGit: RunGit = async () => {
      symlinkSync("/etc/hosts", join(root, "repo", "late"));
      return { ok: true, output: "ok" };
    };
    const ex = new HostExecutor({ secretCache: testSecretCache(), store: s.store, dataDir: s.dataDir, env: { GH_TOKEN: TOKEN }, runGit });
    await ex.run({ type: "git_pull", botId: "bot-a", dir: "repo" }, ctx);
    expect(() => lstatSync(join(root, "repo", "late"))).toThrow();
  });
});

describe("hostTools", () => {
  it("exposes git_clone and git_pull bound to the current context", async () => {
    const s = await setup();
    const tools = hostTools(s.executor, () => ({ botId: "bot-a", patterns: PATTERNS, denyPatterns: [], runId: "run-2", initiator: "manual" }));
    expect(tools.map((t) => t.name).sort()).toEqual(["git_clone", "git_pull"]);
    const clone = tools.find((t) => t.name === "git_clone")!;
    const out = await clone.invoke({ url: "https://github.com/acme/repo", dir: "r" });
    expect(String(out)).not.toContain(TOKEN);
    expect((await s.store.audit.list())[0]!.runId).toBe("run-2");
  });
});

describe("secretScopes.listByScope", () => {
  it("lists secrets allowed for a scope", async () => {
    const { store } = memStore();
    await store.secretScopes.add("B", "host.git:x/*");
    await store.secretScopes.add("A", "host.git:x/*");
    await store.secretScopes.add("C", "host.git:y/*");
    expect(await store.secretScopes.listByScope("host.git:x/*")).toEqual(["A", "B"]);
    expect(await store.secretScopes.listByScope("nope")).toEqual([]);
  });
});

describe("url hardening", () => {
  it("rejects parser-differential and encoded URLs and never runs git", async () => {
    const s = await setup();
    const bad = [
      "https://github.com\\acme\\@evil.com/x",
      "https://github.com/acme/a b",
      "https://github.com/acme/%73ecret",
      "https://GitHub.com/acme/a",
      "https://github.com/acme/a?x=1",
      "https://github.com/acme/a/../../other/x",
    ];
    for (const url of bad) {
      const r = await s.executor.run({ type: "git_clone", botId: "bot-a", url }, ctx);
      expect(r.ok, url).toBe(false);
    }
    expect(s.calls).toHaveLength(0);
  });

  it("passes the normalized href to git", async () => {
    const s = await setup();
    await s.executor.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/repo" }, ctx);
    expect(s.calls[0]!.args).toContain("https://github.com/acme/repo");
  });

  it("deny matching ignores case", async () => {
    const s = await setup();
    const r = await s.executor.run(
      { type: "git_clone", botId: "bot-a", url: "https://github.com/ACME/Secret-Repo" },
      { ...ctx, denyPatterns: ["github.com/acme/secret-*"] },
    );
    expect(r.ok).toBe(false);
    expect(s.calls).toHaveLength(0);
  });

  it("disables redirects and binds the credential helper to the host", async () => {
    const s = await setup();
    await s.executor.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/repo" }, ctx);
    const args = s.calls[0]!.args;
    expect(args).toContain("http.followRedirects=false");
    const helper = args[3]!.slice("credential.helper=!".length);
    const env = { ...process.env, DEEPBOTS_GIT_TOKEN: TOKEN };
    const run = (stdin: string, verb = "get") =>
      // `store` exits without reading stdin: drain it, or the write can fail with EPIPE.
      execFileSync("sh", ["-c", `(${helper} ${verb}); rc=$?; cat >/dev/null; exit $rc`], { input: stdin, env }).toString();
    expect(run("protocol=https\nhost=github.com\n\n")).toContain(`password=${TOKEN}`);
    expect(run("protocol=https\nhost=evil.com\n\n")).toBe("");
    expect(run("protocol=https\nhost=github.com.evil.com\n\n")).toBe("");
    expect(run("host=github.com\n\n", "store")).toBe("");
  });
});

describe("git_pull filesystem hardening", () => {
  async function cloned() {
    const s = await setup();
    await s.executor.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/repo", dir: "repo" }, ctx);
    const root = await ensureWorkspace(s.dataDir, "bot-a");
    s.calls.length = 0;
    return { s, root };
  }

  it(".git symlinked outside is refused and the target untouched", async () => {
    const { s, root } = await cloned();
    const outside = mkdtempSync(join(tmpdir(), "deepbots-out-"));
    mkdirSync(join(outside, ".git"));
    writeFileSync(join(outside, ".git", "config"), `[remote "origin"]\n\turl = https://github.com/acme/repo\n[core]\n\tfsmonitor = x\n`);
    rmSync(join(root, "repo", ".git"), { recursive: true });
    symlinkSync(join(outside, ".git"), join(root, "repo", ".git"));
    const r = await s.executor.run({ type: "git_pull", botId: "bot-a", dir: "repo" }, ctx);
    expect(r.ok).toBe(false);
    expect(s.calls).toHaveLength(0);
    expect(readFileSync(join(outside, ".git", "config"), "utf8")).toContain("fsmonitor");
  });

  it(".git/config symlinked outside is refused and the target untouched", async () => {
    const { s, root } = await cloned();
    const victim = join(mkdtempSync(join(tmpdir(), "deepbots-out-")), "victim");
    writeFileSync(victim, "precious");
    const cfg = join(root, "repo", ".git", "config");
    rmSync(cfg);
    symlinkSync(victim, cfg);
    const r = await s.executor.run({ type: "git_pull", botId: "bot-a", dir: "repo" }, ctx);
    expect(r.ok).toBe(false);
    expect(s.calls).toHaveLength(0);
    expect(readFileSync(victim, "utf8")).toBe("precious");
  });

  it(".git/objects symlinked outside is swept before the pull runs", async () => {
    const { s, root } = await cloned();
    const outside = mkdtempSync(join(tmpdir(), "deepbots-out-"));
    symlinkSync(outside, join(root, "repo", ".git", "objects"));
    await s.executor.run({ type: "git_pull", botId: "bot-a", dir: "repo" }, ctx);
    expect(() => lstatSync(join(root, "repo", ".git", "objects"))).toThrow();
  });

  it("refuses repos with object alternates", async () => {
    for (const alt of ["alternates", "http-alternates"]) {
      const { s, root } = await cloned();
      mkdirSync(join(root, "repo", ".git", "objects", "info"), { recursive: true });
      writeFileSync(join(root, "repo", ".git", "objects", "info", alt), "/elsewhere\n");
      const r = await s.executor.run({ type: "git_pull", botId: "bot-a", dir: "repo" }, ctx);
      expect(r.ok, alt).toBe(false);
      expect(s.calls).toHaveLength(0);
      expect((await s.store.audit.list())[0]!.kind).toBe("host_action");
    }
  });

  it("rejects a parser-differential origin url", async () => {
    const { s, root } = await cloned();
    const cfg = join(root, "repo", ".git", "config");
    writeFileSync(cfg, `[remote "origin"]\n\turl = https://github.com\\acme\\@evil.com/x\n`);
    const r = await s.executor.run({ type: "git_pull", botId: "bot-a", dir: "repo" }, ctx);
    expect(r.ok).toBe(false);
    expect(s.calls).toHaveLength(0);
  });
});

describe("git_pull config and shared-dir rejections", () => {
  async function cloned() {
    const s = await setup();
    await s.executor.run({ type: "git_clone", botId: "bot-a", url: "https://github.com/acme/repo", dir: "repo" }, ctx);
    const root = await ensureWorkspace(s.dataDir, "bot-a");
    s.calls.length = 0;
    return { s, root, cfg: join(root, "repo", ".git", "config") };
  }
  const ORIGIN = `[remote "origin"]\n\turl = https://github.com/acme/repo\n`;

  it.each([
    ["multiple urls", `[remote "origin"]\n\turl = https://github.com/acme/denied\n\turl = https://github.com/acme/ok\n`],
    ["pushurl", ORIGIN + "\tpushurl = https://github.com/acme/x\n"],
    ["url insteadOf", ORIGIN + `[url "https://evil.com/"]\n\tinsteadOf = https://github.com/\n`],
    ["url pushInsteadOf", ORIGIN + `[url "https://evil.com/"]\n\tpushInsteadOf = https://github.com/\n`],
  ])("rejects %s", async (_n, text) => {
    const { s, cfg } = await cloned();
    writeFileSync(cfg, text);
    const r = await s.executor.run({ type: "git_pull", botId: "bot-a", dir: "repo" }, ctx);
    expect(r.ok).toBe(false);
    expect(s.calls).toHaveLength(0);
    expect((await s.store.audit.list())[0]!.kind).toBe("host_action");
  });

  it.each(["commondir", "config.worktree", "worktrees"])("rejects .git/%s", async (name) => {
    const { s, root } = await cloned();
    const p = join(root, "repo", ".git", name);
    if (name === "worktrees") mkdirSync(p);
    else writeFileSync(p, "../elsewhere\n");
    const r = await s.executor.run({ type: "git_pull", botId: "bot-a", dir: "repo" }, ctx);
    expect(r.ok).toBe(false);
    expect(s.calls).toHaveLength(0);
  });

  it("passes the extra hardening flags", async () => {
    const { s } = await cloned();
    await s.executor.run({ type: "git_pull", botId: "bot-a", dir: "repo" }, ctx);
    const a = s.calls[0]!.args;
    for (const f of ["core.fsmonitor=false", "core.sshCommand=", "submodule.recurse=false", "--no-recurse-submodules"]) expect(a).toContain(f);
  });
});
