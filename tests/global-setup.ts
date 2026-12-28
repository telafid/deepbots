import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import Docker from "dockerode";
import { resolveDockerSocket, runtimeEnv } from "../src/config/env.ts";
import { dockerAvailable, SANDBOX_IMAGE } from "./helpers/docker.ts";

/**
 * Uid of the image's `bot` user. Workspaces are 0700 and owned by the host user; a Linux bind
 * mount keeps that uid, so the bot must share it (GitHub runners are 1001). Docker on macOS maps
 * ownership itself. Root and system uids keep the image's default.
 */
export function botUid(platform: string = process.platform, uid: number = process.getuid?.() ?? 1000): number {
  return platform === "linux" && uid >= 1000 ? uid : 1000;
}

async function imageExists(socketPath: string): Promise<boolean> {
  try {
    await new Docker({ socketPath }).getImage(SANDBOX_IMAGE).inspect();
    return true;
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode === 404) return false;
    throw e;
  }
}

/** Builds the sandbox image when Docker answers and the image is missing. A failed build fails the run. */
export default async function setup(): Promise<void> {
  if (!(await dockerAvailable())) return;
  const socketPath = resolveDockerSocket();
  if (await imageExists(socketPath)) return;
  console.log(`[setup] ${SANDBOX_IMAGE} is missing: building it`);
  // Send the build to the engine the suites use. The CLI prefers DOCKER_CONTEXT over DOCKER_HOST, so drop it.
  execFileSync("pnpm", ["run", "sandbox:build", "--build-arg", `BOT_UID=${botUid()}`], {
    cwd: resolve(import.meta.dirname, ".."),
    env: { ...runtimeEnv(), DOCKER_HOST: `unix://${socketPath}`, DOCKER_CONTEXT: undefined },
    stdio: "inherit",
  });
}
