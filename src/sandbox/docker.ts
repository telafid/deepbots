import { posix } from "node:path";
import { PassThrough } from "node:stream";
import type Docker from "dockerode";
import {
  BaseSandbox,
  type ExecuteResponse,
  type FileDownloadResponse,
  type FileOperationError,
  type FileUploadResponse,
} from "deepagents";

const WORKSPACE = "/workspace";
const MAX_OUTPUT_BYTES = 200_000;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const HOST_GUARD_EXTRA_SEC = 5;

export interface RawExecResult {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
}

/**
 * Runs `cmd` in the container as user `bot`, wrapped in `timeout -s KILL`
 * (Docker exec has no timeout of its own), with a host-side guard as backup.
 * Output beyond `maxBytes` (stdout + stderr) is dropped but still drained.
 */
export async function execRaw(
  container: Docker.Container,
  cmd: string[],
  opts: { timeoutSec: number; maxBytes: number; stdin?: Uint8Array },
): Promise<RawExecResult> {
  const exec = await container.exec({
    Cmd: ["timeout", "-s", "KILL", String(opts.timeoutSec), ...cmd],
    User: "bot",
    WorkingDir: WORKSPACE,
    AttachStdout: true,
    AttachStderr: true,
    AttachStdin: opts.stdin !== undefined,
    Tty: false, // Tty true merges the streams and breaks demux
  });
  const stream = await exec.start({ hijack: true, stdin: opts.stdin !== undefined });

  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let size = 0;
  let truncated = false;
  const sink = (into: Buffer[]) => {
    const p = new PassThrough();
    p.on("data", (chunk: Buffer) => {
      const room = opts.maxBytes - size;
      if (room <= 0) {
        truncated = true;
        return;
      }
      if (chunk.length > room) truncated = true;
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      into.push(part);
      size += part.length;
    });
    return p;
  };
  container.modem.demuxStream(stream, sink(out), sink(err));

  const finished = new Promise<"done">((resolve) => {
    stream.on("end", () => resolve("done"));
    stream.on("close", () => resolve("done"));
    stream.on("error", () => resolve("done")); // e.g. EPIPE when the command exits before reading stdin
  });
  if (opts.stdin !== undefined) stream.end(Buffer.from(opts.stdin));

  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<"guard">((resolve) => {
    timer = setTimeout(() => resolve("guard"), (opts.timeoutSec + HOST_GUARD_EXTRA_SEC) * 1000);
  });
  const winner = await Promise.race([finished, guard]);
  clearTimeout(timer);
  if (winner === "guard") stream.destroy();

  // ExitCode is set shortly after the stream ends; poll briefly.
  let exitCode: number | null = null;
  for (let i = 0; i < 20; i++) {
    const info = await exec.inspect();
    if (!info.Running) {
      exitCode = info.ExitCode;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return {
    stdout: Buffer.concat(out),
    stderr: Buffer.concat(err),
    exitCode,
    timedOut: winner === "guard" || exitCode === 137,
    truncated,
  };
}

/** Returns the normalized container path, or null if it is not `/workspace` or below. */
export function normalizeWorkspacePath(p: string): string | null {
  if (typeof p !== "string" || p.includes("\0") || !p.startsWith("/")) return null;
  const n = posix.normalize(p);
  return n === WORKSPACE || n === WORKSPACE + "/" || n.startsWith(WORKSPACE + "/") ? n : null;
}

// File scripts take the path as $1 (never interpolated) and report errors by exit code.
const UPLOAD_SCRIPT = [
  'p="$1"',
  '[ -d "$p" ] && exit 21',
  'mkdir -p -- "$(dirname -- "$p")" 2>/dev/null || exit 22',
  'cat > "$p" 2>/dev/null || exit 23',
].join("\n");

const DOWNLOAD_SCRIPT = [
  'p="$1"',
  '[ -e "$p" ] || exit 20',
  '[ -d "$p" ] && exit 21',
  '[ -f "$p" ] || exit 22', // FIFO, device, socket: refuse instead of blocking or streaming forever
  '[ -r "$p" ] || exit 23',
  'exec cat -- "$p"',
].join("\n");

function mapExit(code: number | null): FileOperationError {
  switch (code) {
    case 20:
      return "file_not_found";
    case 21:
      return "is_directory";
    case 23:
      return "permission_denied";
    default:
      return "invalid_path";
  }
}

export interface DockerSandboxOptions {
  botId: string;
  commandTimeoutSec: number;
  /** Returns a running container for this bot and records the use. */
  acquire: () => Promise<Docker.Container>;
}

/**
 * deepagents backend for one bot. Every operation, file I/O included, runs
 * inside the bot's container, where `/workspace` is the only writable mount.
 */
export class DockerSandbox extends BaseSandbox {
  readonly id: string;
  readonly botId: string;
  private readonly timeoutSec: number;
  private readonly acquire: () => Promise<Docker.Container>;

  constructor(opts: DockerSandboxOptions) {
    super();
    this.botId = opts.botId;
    this.id = `docker:${opts.botId}`;
    this.timeoutSec = opts.commandTimeoutSec;
    this.acquire = opts.acquire;
  }

  async execute(command: string): Promise<ExecuteResponse> {
    const container = await this.acquire();
    const r = await execRaw(container, ["bash", "-lc", command], {
      timeoutSec: this.timeoutSec,
      maxBytes: MAX_OUTPUT_BYTES,
    });
    let output = r.stdout.toString("utf8") + r.stderr.toString("utf8");
    if (r.timedOut) output += `\n[command killed after ${this.timeoutSec}s timeout]`;
    return { output, exitCode: r.exitCode, truncated: r.truncated };
  }

  async uploadFiles(files: Array<[string, Uint8Array]>): Promise<FileUploadResponse[]> {
    const results: FileUploadResponse[] = [];
    for (const [path, content] of files) {
      const target = normalizeWorkspacePath(path);
      if (!target) {
        results.push({ path, error: "invalid_path" });
        continue;
      }
      try {
        const container = await this.acquire();
        const r = await execRaw(container, ["bash", "-c", UPLOAD_SCRIPT, "_", target], {
          timeoutSec: this.timeoutSec,
          maxBytes: 64 * 1024,
          stdin: content,
        });
        results.push({ path, error: r.exitCode === 0 ? null : mapExit(r.exitCode) });
      } catch {
        results.push({ path, error: "invalid_path" });
      }
    }
    return results;
  }

  async downloadFiles(paths: string[]): Promise<FileDownloadResponse[]> {
    const results: FileDownloadResponse[] = [];
    for (const path of paths) {
      const target = normalizeWorkspacePath(path);
      if (!target) {
        results.push({ path, content: null, error: "invalid_path" });
        continue;
      }
      try {
        const container = await this.acquire();
        const r = await execRaw(container, ["bash", "-c", DOWNLOAD_SCRIPT, "_", target], {
          timeoutSec: this.timeoutSec,
          maxBytes: MAX_DOWNLOAD_BYTES,
        });
        if (r.exitCode === 0 && !r.truncated && r.stderr.length === 0) {
          results.push({ path, content: new Uint8Array(r.stdout), error: null });
        } else {
          // Oversized files are refused rather than returned truncated.
          results.push({ path, content: null, error: r.exitCode === 0 ? "invalid_path" : mapExit(r.exitCode) });
        }
      } catch {
        results.push({ path, content: null, error: "invalid_path" });
      }
    }
    return results;
  }
}
