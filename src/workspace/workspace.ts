import { lstat, mkdir, readdir, realpath, unlink, chmod } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

const BOT_ID = /^[a-z0-9-]{1,40}$/;
const CONTAINER_ROOT = "/workspace";

export class PathError extends Error {
  readonly code = "invalid_path";
  constructor(message: string) {
    super(message);
    this.name = "PathError";
  }
}

function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

/** Creates `<dataDir>/bots/<botId>/workspace` (mode 0700) and returns its real path. */
export async function ensureWorkspace(dataDir: string, botId: string): Promise<string> {
  if (!BOT_ID.test(botId)) throw new Error(`invalid bot id: ${JSON.stringify(botId)}`);
  const dir = resolve(dataDir, "bots", botId, "workspace");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700); // mkdir mode is masked by umask and skipped if the dir exists
  return realpath(dir);
}

/**
 * Maps a container path (`/workspace/...`) or a relative path into `root` and
 * verifies, after resolving symlinks, that it cannot leave `root`.
 * Returns the canonical path: realpath of the deepest existing ancestor joined
 * with the remaining (not yet existing) segments.
 *
 * Caller contract: host code must not do file I/O on a bot root while that
 * bot's container is running, except through this resolver AND with a re-check
 * after open (the container can swap a directory for a symlink between the
 * check and the use). Bot file tools do their I/O inside the container.
 */
export async function resolveInBotRoot(root: string, p: string): Promise<string> {
  if (typeof p !== "string" || p.includes("\0")) throw new PathError("invalid path");
  const realRoot = await realpath(root);

  let rel: string;
  if (p === CONTAINER_ROOT || p.startsWith(CONTAINER_ROOT + "/")) {
    rel = p.slice(CONTAINER_ROOT.length);
  } else if (p.startsWith("/")) {
    throw new PathError(`absolute path outside ${CONTAINER_ROOT}: ${p}`);
  } else {
    rel = p;
  }

  const target = resolve(realRoot, "." + sep + rel.replace(/^\/+/, ""));
  if (!inside(realRoot, target)) throw new PathError(`path escapes workspace: ${p}`);

  // Resolve the deepest existing ancestor; a dangling symlink counts as escaping
  // because a later write would create its target outside the root.
  let probe = target;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = await realpath(probe);
      if (!inside(realRoot, real)) throw new PathError(`path escapes workspace: ${p}`);
      return rest.length ? join(real, ...rest) : real;
    } catch (err) {
      if (err instanceof PathError) throw err;
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new PathError(`unresolvable path: ${p}`);
      try {
        await lstat(probe);
        throw new PathError(`dangling symlink in path: ${p}`);
      } catch (e2) {
        if (e2 instanceof PathError) throw e2;
        if ((e2 as NodeJS.ErrnoException).code !== "ENOENT") throw new PathError(`unresolvable path: ${p}`);
      }
      const parent = dirname(probe);
      if (parent === probe) throw new PathError(`path escapes workspace: ${p}`);
      rest.unshift(basename(probe));
      probe = parent;
    }
  }
}

/** Deletes every symlink under `root` whose target is outside `root` (or dangling). */
export async function removeEscapingSymlinks(root: string): Promise<string[]> {
  const realRoot = await realpath(root);
  const removed: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let escapes = false;
        try {
          escapes = !inside(realRoot, await realpath(full));
        } catch {
          escapes = true;
        }
        if (escapes) {
          await unlink(full);
          removed.push(full);
        }
      } else if (entry.isDirectory()) {
        await walk(full);
      }
    }
  };
  await walk(realRoot);
  return removed;
}
