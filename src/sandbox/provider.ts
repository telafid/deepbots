import { realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import Docker from "dockerode";
import type { BaseSandbox } from "deepagents";
import { ensureWorkspace } from "../workspace/workspace.ts";
import { DockerSandbox, execRaw } from "./docker.ts";

const LABEL = "deepbots.bot";
const EPHEMERAL_LABEL = "deepbots.ephemeral";
const EPHEMERAL_MAX_BYTES = 1_000_000;

export type EphemeralRun = { image: string; cmd: string[]; stdin: string; timeoutSec: number };
export type EphemeralResult = { stdout: string; stderr: string; exitCode: number };

export type SandboxSpec = {
  botId: string;
  workspaceRoot: string;
  image: string;
  memoryMb: number;
  cpus: number;
  network: "none";
};

export type BotSandbox = BaseSandbox & { readonly botId: string };

export interface SandboxProvider {
  get(spec: SandboxSpec): Promise<BotSandbox>;
  stop(botId: string): Promise<void>;
  destroy(botId: string): Promise<void>;
  stopIdle(olderThanMs: number): Promise<string[]>;
}

/**
 * One long-lived, hardened container per bot, found by label `deepbots.bot`.
 * A `BotSandbox` handle stays valid after `stop`/`stopIdle`/`destroy`: its
 * next operation starts (or recreates) the container.
 */
export class DockerSandboxProvider implements SandboxProvider {
  private readonly docker: Docker;
  private readonly commandTimeoutSec: number;
  private readonly lastUsed = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<Docker.Container>>();

  constructor(opts: { socketPath: string; commandTimeoutSec: number }) {
    this.docker = new Docker({ socketPath: opts.socketPath });
    this.commandTimeoutSec = opts.commandTimeoutSec;
  }

  async get(spec: SandboxSpec): Promise<BotSandbox> {
    const acquire = () => this.acquire(spec);
    await acquire();
    return new DockerSandbox({ botId: spec.botId, commandTimeoutSec: this.commandTimeoutSec, acquire });
  }

  async stop(botId: string): Promise<void> {
    this.lastUsed.delete(botId);
    for (const c of await this.find(botId)) {
      if (c.State === "running") await this.docker.getContainer(c.Id).stop({ t: 1 }).catch(() => {});
    }
  }

  async destroy(botId: string): Promise<void> {
    this.lastUsed.delete(botId);
    for (const c of await this.find(botId)) {
      await this.docker.getContainer(c.Id).remove({ force: true });
    }
  }

  async stopIdle(olderThanMs: number): Promise<string[]> {
    const now = Date.now();
    const idle = [...this.lastUsed].filter(([, t]) => now - t > olderThanMs).map(([id]) => id);
    for (const id of idle) await this.stop(id);
    return idle;
  }

  /**
   * Runs `cmd` once in a fresh container with the same hardening as a bot
   * sandbox but no workspace bind, then removes it. The container keeps itself
   * alive only for `timeoutSec + 30` s, so a crash here cannot leak it for long.
   * A timeout reports exit code 137.
   */
  async runEphemeral(run: EphemeralRun): Promise<EphemeralResult> {
    if (!Number.isInteger(run.timeoutSec) || run.timeoutSec <= 0 || run.timeoutSec > 120) {
      throw new Error("timeoutSec must be an integer in (0, 120]");
    }
    const container = await this.docker.createContainer({
      Image: run.image,
      User: "bot",
      WorkingDir: "/tmp",
      Env: [],
      Cmd: ["sleep", String(run.timeoutSec + 30)],
      Labels: { [EPHEMERAL_LABEL]: "1" },
      NetworkDisabled: true,
      HostConfig: { ...hardenedHostConfig(256, 0.5), AutoRemove: true },
    });
    try {
      await container.start();
      const r = await execRaw(container, run.cmd, {
        timeoutSec: run.timeoutSec, maxBytes: EPHEMERAL_MAX_BYTES, stdin: Buffer.from(run.stdin),
      });
      return {
        stdout: r.stdout.toString("utf8"),
        stderr: r.stderr.toString("utf8"),
        exitCode: r.timedOut ? 137 : (r.exitCode ?? 1),
      };
    } finally {
      await container.remove({ force: true }).catch(() => {});
    }
  }

  /**
   * The spec's root must be `<dataDir>/bots/<botId>/workspace`; ensureWorkspace
   * creates it (0700) and the provider binds only that canonical path.
   */
  private async checkedRoot(spec: SandboxSpec): Promise<string> {
    if (spec.network !== "none") throw new Error(`sandbox network must be "none"`);
    const tail = resolve(spec.workspaceRoot).split(sep).slice(-3).join("/");
    if (tail !== `bots/${spec.botId}/workspace`) {
      throw new Error(`workspaceRoot is not the workspace of bot ${spec.botId}`);
    }
    const dataDir = resolve(spec.workspaceRoot, "..", "..", "..");
    const root = await ensureWorkspace(dataDir, spec.botId);
    if (root !== (await realpath(spec.workspaceRoot))) {
      throw new Error(`workspaceRoot is not the workspace of bot ${spec.botId}`);
    }
    return root;
  }

  private find(botId: string) {
    return this.docker.listContainers({ all: true, filters: { label: [`${LABEL}=${botId}`] } });
  }

  /** Serialized per bot so concurrent callers never create two containers. */
  private acquire(spec: SandboxSpec): Promise<Docker.Container> {
    const pending = this.inflight.get(spec.botId);
    if (pending) return pending;
    const p = this.ensureRunning(spec).finally(() => this.inflight.delete(spec.botId));
    this.inflight.set(spec.botId, p);
    return p;
  }

  private async ensureRunning(spec: SandboxSpec): Promise<Docker.Container> {
    // Re-checked on every acquire: a stale handle may recreate the container
    // after the host folder was removed, and the folder must come back as 0700.
    const root = await this.checkedRoot(spec);
    const desired = containerOptions(spec, root);
    const imageId = (await this.docker.getImage(spec.image).inspect()).Id;
    let container: Docker.Container | undefined;
    for (const c of await this.find(spec.botId)) {
      const handle = this.docker.getContainer(c.Id);
      const info = await handle.inspect();
      if (!container && matchesHardening(info, desired, imageId)) {
        container = handle;
        if (!info.State.Running) await handle.start();
      } else {
        await handle.remove({ force: true }); // duplicate, stale, or hardening drifted
      }
    }
    if (!container) {
      container = await this.docker.createContainer(desired);
      await container.start();
    }
    this.lastUsed.set(spec.botId, Date.now());
    return container;
  }
}

function containerOptions(spec: SandboxSpec, root: string): Docker.ContainerCreateOptions {
  return {
    name: `deepbots-${spec.botId}`,
    Image: spec.image,
    User: "bot",
    WorkingDir: "/workspace",
    Env: [],
    Labels: { [LABEL]: spec.botId },
    NetworkDisabled: true,
    HostConfig: { ...hardenedHostConfig(spec.memoryMb, spec.cpus), Binds: [`${root}:/workspace:rw`] },
  };
}

/** Hardening shared by bot sandboxes and ephemeral script containers (no binds). */
function hardenedHostConfig(memoryMb: number, cpus: number): Docker.HostConfig {
  return {
    NetworkMode: "none",
    ReadonlyRootfs: true,
    Tmpfs: { "/tmp": "rw,size=64m" },
    CapDrop: ["ALL"],
    SecurityOpt: ["no-new-privileges"],
    PidsLimit: 256,
    Init: true, // reaps orphaned processes so zombies do not eat PidsLimit
    Memory: memoryMb * 1024 * 1024,
    MemorySwap: memoryMb * 1024 * 1024,
    NanoCpus: Math.round(cpus * 1e9),
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** True only if an existing container has exactly the hardening we would create it with. */
function matchesHardening(
  info: Docker.ContainerInspectInfo,
  want: Docker.ContainerCreateOptions,
  imageId: string,
): boolean {
  const have = info.HostConfig as Docker.HostConfig;
  const w = want.HostConfig!;
  return (
    info.Image === imageId &&
    info.Config.User === want.User &&
    have.NetworkMode === w.NetworkMode &&
    have.ReadonlyRootfs === w.ReadonlyRootfs &&
    have.Init === w.Init &&
    have.PidsLimit === w.PidsLimit &&
    have.Memory === w.Memory &&
    have.MemorySwap === w.MemorySwap &&
    have.NanoCpus === w.NanoCpus &&
    same(have.CapDrop, w.CapDrop) &&
    same(have.SecurityOpt, w.SecurityOpt) &&
    same(have.Tmpfs, w.Tmpfs) &&
    same(have.Binds, w.Binds) &&
    (have.Mounts ?? []).length === 0
  );
}
