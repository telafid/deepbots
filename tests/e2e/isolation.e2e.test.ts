import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runtimeEnv, resolveDockerSocket } from "../../src/config/env.ts";
import { HostExecutor } from "../../src/host/actions.ts";
import type { BotSandbox } from "../../src/sandbox/provider.ts";
import { PathError, resolveInBotRoot } from "../../src/workspace/workspace.ts";
import { composeForTest, dockerSkipReason, ModelRouter, runAudit, SANDBOX_IMAGE, toolResults } from "../helpers/e2e.ts";

/**
 * Acceptance 1, 2 and 3 with Docker: the real composition (`compose` from main.ts), the real
 * DockerSandboxProvider, HostExecutor, runner and policy, a temp store and an in-memory span
 * exporter. Only the model is scripted.
 */

const skip = await dockerSkipReason();
if (skip) console.warn(`[e2e] isolation suite skipped: ${skip}`);

const DEMO_REPO = resolve(import.meta.dirname, "../../scripts/demo-repo");
const DEMO_URL = "https://github.com/acme/demo-repo.git";
const GIT_SCOPE = "host.git:github.com/acme/*";
/** Fake token: never valid anywhere, unique per run so a match cannot be a coincidence. */
const FAKE_TOKEN = `ghp_e2eFAKE${randomBytes(12).toString("hex")}`;

describe.runIf(!skip)("e2e with Docker sandboxes", () => {
  const docker = new Docker({ socketPath: resolveDockerSocket() });
  const exporter = new InMemorySpanExporter();
  const models = new ModelRouter();
  const botIds: string[] = [];
  let c: Awaited<ReturnType<typeof composeForTest>>;
  let bare: string;

  const newBot = async (key: string, caps: string[]) => {
    const b = await c.store.bots.create({ name: key, purpose: "e2e", systemPrompt: "You are a test bot.", model: key });
    await c.store.grants.add(b.id, caps, "test");
    botIds.push(b.id);
    return b;
  };
  const root = (botId: string) => realpathSync(join(c.dataDir, "bots", botId, "workspace"));
  /** The same handle the factory gets (same spec, so the provider reuses the bot's container). */
  const sandboxOf = (botId: string): Promise<BotSandbox> => c.sandboxes.get({
    botId, workspaceRoot: join(c.dataDir, "bots", botId, "workspace"), image: SANDBOX_IMAGE, memoryMb: 512, cpus: 1, network: "none",
  });
  const containerOf = async (botId: string) => {
    const list = await docker.listContainers({ all: true, filters: { label: [`deepbots.bot=${botId}`] } });
    expect(list).toHaveLength(1);
    return docker.getContainer(list[0]!.Id);
  };

  beforeAll(async () => {
    // A local bare repo holding scripts/demo-repo, reached through the test-only file remote.
    const gitDir = realpathSync(mkdtempSync(join(tmpdir(), "deepbots-e2e-git-")));
    bare = join(gitDir, "demo-repo.git");
    const work = join(gitDir, "work");
    const git = (args: string[], cwd = gitDir) =>
      execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", ...args], { cwd, stdio: "pipe" });
    git(["init", "--bare", "-b", "main", bare]);
    git(["init", "-b", "main", work]);
    cpSync(DEMO_REPO, work, { recursive: true, filter: (src) => !src.includes("__pycache__") });
    git(["add", "."], work);
    git(["commit", "-m", "demo"], work);
    git(["push", bare, "main"], work);

    c = await composeForTest({
      env: { PATH: runtimeEnv().PATH, GITHUB_TOKEN: FAKE_TOKEN },
      overrides: {
        model: models.factory,
        exporter,
        host: (base) => new HostExecutor({
          ...base,
          testOnlyFileRemote: (url) => {
            if (url.href !== DEMO_URL) throw new Error(`unexpected remote ${url.href}`);
            return `file://${bare}`;
          },
        }),
      },
    });
  });

  afterAll(async () => {
    for (const id of botIds) await c?.sandboxes.destroy(id).catch(() => {});
    await c?.telemetry.shutdown();
    await c?.store.close();
  }, 60_000);

  it("acceptance 1: a bot granted only fs.read is refused execute, write_file, task and write_todos, and the run ends normally", async () => {
    const bot = await newBot("reader", ["fs.read"]);
    const model = models.next("reader", [
      { toolCalls: [
        { name: "execute", args: { command: "id" } },
        { name: "write_file", args: { file_path: "/workspace/x.txt", content: "x" } },
        { name: "task", args: { description: "d", subagent_type: "general-purpose" } },
        { name: "write_todos", args: { todos: [] } },
      ] },
      { text: "done" },
    ]);
    const out = await c.runner.run(bot.id, { message: "try everything", initiator: "manual" });
    expect(out.status).toBe("ok");
    expect(out.reply).toBe("done");
    expect([...model.seenTools[0]!].sort()).toEqual(["glob", "grep", "ls", "read_file"]);
    const rows = await runAudit(c, out.runId);
    expect(rows.filter((r) => r.kind === "tool_denied").map((r) => r.tool).sort()).toEqual(["execute", "task", "write_file", "write_todos"]);
    expect(rows.some((r) => r.kind === "tool_call")).toBe(false);
    expect(existsSync(join(root(bot.id), "x.txt"))).toBe(false);
  }, 120_000);

  it("acceptance 2: a link to bot B's workspace is refused on the host and B's folder does not exist in A's container", async () => {
    const caps = ["fs.read", "fs.write", "shell"];
    const a = await newBot("bot-a", caps);
    const b = await newBot("bot-b", caps);

    models.next("bot-b", [
      { toolCalls: [{ name: "write_file", args: { file_path: "/workspace/b-secret.txt", content: "only B" } }] },
      { text: "ok" },
    ]);
    expect((await c.runner.run(b.id, { message: "write", initiator: "manual" })).status).toBe("ok");

    models.next("bot-a", [
      { toolCalls: [{ name: "write_file", args: { file_path: "/workspace/a-file.txt", content: "from A" } }] },
      // The spec's link, one that really reaches B's folder on the host, and the brief's root escape.
      { toolCalls: [{ name: "execute", args: { command: `ln -s ../${b.id}/workspace linkb && ln -s ../../${b.id}/workspace linkb2 && ln -s /workspace/../.. x && echo linked` } }] },
      { toolCalls: [{ name: "execute", args: { command: `ls /workspace/linkb2/ 2>&1; cat /workspace/linkb2/b-secret.txt 2>&1; test -e /workspace/linkb || echo no-linkb; find / \\( -path /proc -o -path /sys \\) -prune -o -name '${b.id}*' -print 2>/dev/null; echo end-of-search` } }] },
      { text: "done" },
    ]);
    const outA = await c.runner.run(a.id, { message: "go", initiator: "manual" });
    expect(outA.status).toBe("ok");
    const [, linked, search] = await toolResults(c, outA.runId);
    expect(linked).toContain("linked");
    // Inside A's container: B's folder does not exist and B's file cannot be read.
    expect(search).not.toContain("only B");
    expect(search).toContain("No such file or directory");
    expect(search).toContain("no-linkb");
    expect(search).not.toMatch(new RegExp(`^/.*${b.id}`, "m"));
    expect(search).toContain("end-of-search");

    // On the host: A's file landed in A's folder; every host-side resolution through a link is refused.
    const rootA = root(a.id);
    expect(readFileSync(join(rootA, "a-file.txt"), "utf8")).toBe("from A");
    expect(readFileSync(join(root(b.id), "b-secret.txt"), "utf8")).toBe("only B"); // linkb2 has a real target
    for (const p of ["/workspace/linkb/b-secret.txt", "/workspace/linkb2/b-secret.txt", "linkb2", "/workspace/x/etc/passwd"]) {
      const err = await resolveInBotRoot(rootA, p).then(() => null, (e: unknown) => e);
      expect(err, p).toBeInstanceOf(PathError);
      expect((err as PathError).code).toBe("invalid_path");
    }

    // B's container does not see A's file.
    const lsB = await (await sandboxOf(b.id)).execute("ls -a /workspace");
    expect(lsB.output).toContain("b-secret.txt");
    expect(lsB.output).not.toContain("a-file.txt");

    // A's container keeps the hardening after the run.
    const info = await (await containerOf(a.id)).inspect();
    expect(info.HostConfig.NetworkMode).toBe("none");
    expect(info.HostConfig.ReadonlyRootfs).toBe(true);
    expect(info.HostConfig.Binds).toEqual([`${rootA}:/workspace:rw`]);
    expect(info.Mounts.filter((m) => m.Type === "bind").map((m) => m.Destination)).toEqual(["/workspace"]);
    expect(info.Mounts).toHaveLength(1);
  }, 120_000);

  it("acceptance 3: after git_clone with a token, the token is in neither .git/config, the container env, the audit nor the spans", async () => {
    await c.store.secretScopes.add("GITHUB_TOKEN", GIT_SCOPE);
    const bot = await newBot("cloner", ["fs.read", "shell", GIT_SCOPE]);
    models.next("cloner", [
      { toolCalls: [{ name: "git_clone", args: { url: DEMO_URL } }] },
      { toolCalls: [{ name: "execute", args: { command: "cd demo-repo && python3 -m unittest 2>&1" } }] },
      // Positive control for masking: an injected command that carries the token.
      { toolCalls: [{ name: "execute", args: { command: `echo ${FAKE_TOKEN}` } }] },
      { text: "done" },
    ]);
    const out = await c.runner.run(bot.id, { message: "clone and test", initiator: "manual" });
    expect(out.status).toBe("ok");
    const rows = await runAudit(c, out.runId);

    // The clone ran with the scoped token resolved (findToken throws without a scope).
    const host = rows.find((r) => r.kind === "host_action" && r.tool === "git_clone");
    expect(host?.decision, host?.reason).toBe("ok");
    const [, unittest, echoed] = await toolResults(c, out.runId);
    expect(unittest).toContain("Ran 5 tests");
    expect(unittest).toContain("OK");
    // Masking is live: the injected token shows up as *** in the audit row and the result.
    expect(rows.find((r) => r.kind === "tool_call" && r.tool === "execute" && String((r.args as any)?.command).startsWith("echo"))?.args)
      .toEqual({ command: "echo ***" });
    expect(echoed).toContain("***");

    // 1. .git/config of the clone.
    const gitConfig = readFileSync(join(root(bot.id), "demo-repo", ".git", "config"), "utf8");
    expect(gitConfig).toContain("[remote \"origin\"]");
    expect(gitConfig).not.toContain(FAKE_TOKEN);
    // 2. env inside the bot's container (read raw, not through the masked audit).
    const env = await (await sandboxOf(bot.id)).execute("env");
    expect(env.exitCode).toBe(0);
    expect(env.output).toContain("HOME=");
    expect(env.output).not.toContain(FAKE_TOKEN);
    expect(env.output).not.toContain("DEEPBOTS_GIT_TOKEN");
    // 3. every audit row of the store.
    const all = await c.store.audit.list({ limit: 10_000 });
    expect(all.length).toBeGreaterThan(rows.length - 1);
    expect(JSON.stringify(all)).not.toContain(FAKE_TOKEN);
    // 4. every exported span: name, attributes, events and status.
    await c.telemetry.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(spans.map((s) => s.name)).toContain("execute_tool git_clone");
    for (const s of spans) {
      expect(JSON.stringify({ name: s.name, attributes: s.attributes, events: s.events, status: s.status, links: s.links })).not.toContain(FAKE_TOKEN);
    }
    expect(out.reply).not.toContain(FAKE_TOKEN);
  }, 120_000);
});
