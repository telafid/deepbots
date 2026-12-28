import Docker from "dockerode";
import { resolveDockerSocket } from "../../src/config/env.ts";

export const SANDBOX_IMAGE = "deepbots-sandbox:dev";

/** True when the Docker engine answers a ping within 2 s. Never throws. */
export async function dockerAvailable(): Promise<boolean> {
  try {
    const docker = new Docker({ socketPath: resolveDockerSocket() });
    const ping = docker.ping().then(() => true);
    const timeout = new Promise<boolean>((r) => setTimeout(() => r(false), 2000).unref());
    return await Promise.race([ping, timeout]);
  } catch {
    return false;
  }
}
