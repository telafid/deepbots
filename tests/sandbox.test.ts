import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveDockerSocket } from "../src/config/env.ts";
import { DockerSandboxProvider, type SandboxSpec } from "../src/sandbox/provider.ts";
import { ensureWorkspace } from "../src/workspace/workspace.ts";
import { botUid } from "./global-setup.ts";
import { dockerAvailable } from "./helpers/docker.ts";

const IMAGE = "deepbots-sandbox:dev";
const run = Date.now().toString(36);
const idA = `t-${run}-a`;
const idB = `t-${run}-b`;
const idT = `t-${run}-t`;
const idI = `t-${run}-i`;
const idC = `t-${run}-c`;
const idD = `t-${run}-d`;
const allIds = [idA, idB, idT, idI, idC, idD];

const docker = new Docker({ socketPath: resolveDockerSocket() });

async function containersFor(botId: string) {
  return docker.listContainers({ all: true, filters: { label: [`deepbots.bot=${botId}`] } });
}

describe.runIf(await dockerAvailable())("DockerSandboxProvider", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbots-sb-"));
  const provider = new DockerSandboxProvider({ socketPath: resolveDockerSocket(), commandTimeoutSec: 10 });
  const specs: Record<string, SandboxSpec> = {};

  beforeAll(async () => {
    for (const id of allIds) {
      specs[id] = {
        botId: id,
        workspaceRoot: await ensureWorkspace(dataDir, id),
        image: IMAGE,
        memoryMb: 256,
        cpus: 0.5,
        network: "none",
      };
    }
  });

  afterAll(async () => {
    for (const id of allIds) {
      for (const c of await containersFor(id)) await docker.getContainer(c.Id).remove({ force: true }).catch(() => {});
    }
  });

  it("runs a command as bot and returns its output", async () => {
    const sb = await provider.get(specs[idA]!);
    expect(sb.botId).toBe(idA);
    const r = await sb.execute("echo hi");
    expect(r.output).toBe("hi\n");
    expect(r.exitCode).toBe(0);
    expect((await sb.execute("id -u")).output).toBe(`${botUid()}\n`);
  });

  it("applies the hardening flags", async () => {
    await provider.get(specs[idA]!);
    const [c] = await containersFor(idA);
    const info = await docker.getContainer(c!.Id).inspect();
    const hc = info.HostConfig;
    expect(hc.NetworkMode).toBe("none");
    expect(hc.ReadonlyRootfs).toBe(true);
    expect(hc.CapDrop).toEqual(["ALL"]);
    expect(hc.SecurityOpt).toEqual(["no-new-privileges"]);
    expect(hc.PidsLimit).toBe(256);
    expect(hc.Init).toBe(true);
    expect(info.Config.User).toBe("bot");
    expect(hc.Tmpfs).toEqual({ "/tmp": "rw,size=64m" });
    expect(hc.Binds).toEqual([`${specs[idA]!.workspaceRoot}:/workspace:rw`]);
    expect(info.Config.Labels["deepbots.bot"]).toBe(idA);
  });

  it("has no network", async () => {
    const sb = await provider.get(specs[idA]!);
    const r = await sb.execute("curl -sS https://example.com || getent hosts example.com");
    expect(r.exitCode).not.toBe(0);
  });

  it("has a read-only rootfs and a writable workspace bound to the host", async () => {
    const sb = await provider.get(specs[idA]!);
    expect((await sb.execute("touch /etc/x")).exitCode).not.toBe(0);
    expect((await sb.execute("touch /workspace/x")).exitCode).toBe(0);
    expect(existsSync(join(specs[idA]!.workspaceRoot, "x"))).toBe(true);
  });

  it("does not see the other bot nor host secrets", async () => {
    const a = await provider.get(specs[idA]!);
    await provider.get(specs[idB]!);
    const ls = await a.execute("ls / /workspace");
    expect(ls.output).not.toContain(idB);
    const env = await a.execute("cat /proc/1/environ");
    expect(env.output).not.toContain("OPENAI_API_KEY");
  });

  it("kills a command after the timeout", async () => {
    const fast = new DockerSandboxProvider({ socketPath: resolveDockerSocket(), commandTimeoutSec: 1 });
    const sb = await fast.get(specs[idT]!);
    const t0 = Date.now();
    const r = await sb.execute("sleep 5");
    expect(r.exitCode).not.toBe(0);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("supports deepagents file helpers", async () => {
    const sb = await provider.get(specs[idA]!);
    expect((await sb.write("/workspace/n.txt", "a\nb\n")).error).toBeUndefined();
    const read = await sb.read("/workspace/n.txt");
    expect(String(read.content)).toContain("b");
    const grep = await sb.grep("b", "/workspace");
    expect(grep.matches?.some((m) => m.path === "/workspace/n.txt")).toBe(true);
    expect(readFileSync(join(specs[idA]!.workspaceRoot, "n.txt"), "utf8")).toBe("a\nb\n");
  });

  it("uploads and downloads binary bytes inside the container", async () => {
    const sb = await provider.get(specs[idA]!);
    const bytes = new Uint8Array([0, 1, 2, 255, 10, 13, 0]);
    const [up] = await sb.uploadFiles([["/workspace/deep/dir/bin.dat", bytes]]);
    expect(up).toEqual({ path: "/workspace/deep/dir/bin.dat", error: null });
    const [down] = await sb.downloadFiles(["/workspace/deep/dir/bin.dat"]);
    expect(down!.error).toBeNull();
    expect(Array.from(down!.content!)).toEqual(Array.from(bytes));
  });

  it("maps file errors", async () => {
    const sb = await provider.get(specs[idA]!);
    const up = await sb.uploadFiles([
      ["/workspace/../../etc/passwd", new Uint8Array([1])],
      ["/etc/passwd", new Uint8Array([1])],
      ["relative.txt", new Uint8Array([1])],
      ["/workspace/a\0b", new Uint8Array([1])],
      ["/workspace", new Uint8Array([1])],
    ]);
    expect(up.map((r) => r.error)).toEqual(["invalid_path", "invalid_path", "invalid_path", "invalid_path", "is_directory"]);
    const down = await sb.downloadFiles(["/workspace/missing.txt", "/workspace", "/workspace/../etc/passwd"]);
    expect(down.map((r) => r.error)).toEqual(["file_not_found", "is_directory", "invalid_path"]);
    expect(down.every((r) => r.content === null)).toBe(true);
  });

  it("caps execute output at 200 000 bytes", async () => {
    const sb = await provider.get(specs[idA]!);
    const r = await sb.execute("head -c 300000 /dev/zero | tr '\\0' a");
    expect(r.exitCode).toBe(0);
    expect(Buffer.byteLength(r.output)).toBe(200_000);
    expect(r.truncated).toBe(true);
  });

  it("refuses to download a FIFO or a device symlink", async () => {
    const sb = await provider.get(specs[idA]!);
    expect((await sb.execute("mkfifo /workspace/f && ln -s /dev/zero /workspace/z")).exitCode).toBe(0);
    const t0 = Date.now();
    const down = await sb.downloadFiles(["/workspace/f", "/workspace/z"]);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(down.map((r) => r.error)).toEqual(["invalid_path", "invalid_path"]);
    expect(down.every((r) => r.content === null)).toBe(true);
  });

  it("round-trips a 2 MiB binary file", async () => {
    const sb = await provider.get(specs[idA]!);
    const bytes = new Uint8Array(randomBytes(2 * 1024 * 1024));
    expect((await sb.uploadFiles([["/workspace/big.bin", bytes]]))[0]!.error).toBeNull();
    const [down] = await sb.downloadFiles(["/workspace/big.bin"]);
    expect(down!.error).toBeNull();
    expect(Buffer.compare(Buffer.from(down!.content!), Buffer.from(bytes))).toBe(0);
  });

  it("supports deepagents ls, glob and edit", async () => {
    const sb = await provider.get(specs[idA]!);
    await sb.write("/workspace/g/e.txt", "old line\n");
    const ls = await sb.ls("/workspace/g");
    expect(ls.files?.map((f) => f.path)).toEqual(["/workspace/g/e.txt"]);
    const glob = await sb.glob("**/*.txt", "/workspace/g");
    expect(glob.files?.map((f) => f.path)).toEqual(["e.txt"]);
    expect((await sb.edit("/workspace/g/e.txt", "old", "new")).error).toBeUndefined();
    expect(readFileSync(join(specs[idA]!.workspaceRoot, "g", "e.txt"), "utf8")).toBe("new line\n");
  });

  it("replaces a labeled container whose hardening drifted", async () => {
    const root = specs[idD]!.workspaceRoot;
    const rogue = await docker.createContainer({
      name: `deepbots-${idD}`,
      Image: IMAGE,
      Labels: { "deepbots.bot": idD },
      HostConfig: { Binds: [`${root}:/workspace:rw`], Memory: 256 * 1024 * 1024, MemorySwap: 256 * 1024 * 1024, NanoCpus: 5e8 },
    });
    await rogue.start();
    const sb = await provider.get(specs[idD]!);
    const list = await containersFor(idD);
    expect(list).toHaveLength(1);
    expect(list[0]!.Id).not.toBe(rogue.id);
    const hc = (await docker.getContainer(list[0]!.Id).inspect()).HostConfig;
    expect(hc.NetworkMode).toBe("none");
    expect(hc.ReadonlyRootfs).toBe(true);
    expect((await sb.execute("touch /etc/x")).exitCode).not.toBe(0);
  });

  it("creates a single container under concurrent get", async () => {
    await Promise.all([provider.get(specs[idC]!), provider.get(specs[idC]!), provider.get(specs[idC]!)]);
    expect(await containersFor(idC)).toHaveLength(1);
  });

  it("destroy removes the container and the workspace survives", async () => {
    const sb = await provider.get(specs[idB]!);
    await sb.write("/workspace/keep.txt", "kept\n");
    const before = (await containersFor(idB))[0]!.Id;
    await provider.destroy(idB);
    expect(await containersFor(idB)).toHaveLength(0);
    // the old handle recreates the container on its next use
    expect((await sb.execute("cat /workspace/keep.txt")).output).toBe("kept\n");
    const after = (await containersFor(idB))[0]!.Id;
    expect(after).not.toBe(before);
    const again = await provider.get(specs[idB]!);
    expect((await again.execute("cat /workspace/keep.txt")).output).toBe("kept\n");
  });

  it("stop and stopIdle stop containers; a later get restarts them", async () => {
    const sb = await provider.get(specs[idI]!);
    await sb.execute("true");
    expect(await provider.stopIdle(60_000)).not.toContain(idI);
    await new Promise((r) => setTimeout(r, 50));
    const stopped = await provider.stopIdle(10);
    expect(stopped).toContain(idI);
    expect((await containersFor(idI))[0]!.State).not.toBe("running");
    expect((await sb.execute("echo up")).output).toBe("up\n"); // stale handle restarts it
    await provider.stop(idI);
    expect((await containersFor(idI))[0]!.State).not.toBe("running");
  });

  it("rejects a workspaceRoot that is not the bot's own folder", async () => {
    await expect(provider.get({ ...specs[idA]!, workspaceRoot: specs[idB]!.workspaceRoot })).rejects.toThrow();
  });
});
