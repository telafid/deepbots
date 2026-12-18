import { randomBytes } from "node:crypto";
import Docker from "dockerode";
import pg from "pg";
import { resolveDockerSocket } from "../../src/config/env.ts";
import { dockerSkipReason } from "./e2e.ts";

export const POSTGRES_IMAGE = "postgres:17";
export const OWNER_ROLE = "deepbots_owner";
export const APP_ROLE = "deepbots_app";

/** Why the Postgres suites cannot run, or "" when they can. Same gate as the Docker e2e suites. */
export const postgresSkipReason = (): Promise<string> => dockerSkipReason();

export type TestPostgres = {
  /** `deepbots` database as the application role. */
  url: string;
  /** `deepbots` database as the owner role. */
  migrateUrl: string;
  /**
   * A new database copied from `deepbots` (which must have no open connection), with its URLs as
   * the application and owner roles, and `drop()`.
   */
  cloneDatabase(): Promise<{ url: string; migrateUrl: string; drop(): Promise<void> }>;
  /** `postgres` database as the superuser, for tests that change cluster-level grants. */
  superUrl: string;
  stop(): Promise<void>;
};

const secret = () => randomBytes(18).toString("hex");

async function pullIfMissing(docker: Docker, image: string): Promise<void> {
  try {
    await docker.getImage(image).inspect();
    return;
  } catch {
    // pull below
  }
  const stream = await docker.pull(image);
  await new Promise<void>((resolve, reject) => {
    docker.modem.followProgress(stream, (err) => (err ? reject(err) : resolve()));
  });
}

/** Retries a superuser connection until the server accepts it (the image restarts once during init). */
async function waitReady(url: string, deadline: number): Promise<void> {
  for (;;) {
    const c = new pg.Client({ connectionString: url });
    try {
      await c.connect();
      await c.query("SELECT 1");
      await c.end();
      return;
    } catch {
      await c.end().catch(() => undefined);
      if (Date.now() > deadline) throw new Error("postgres did not become ready in time");
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

/**
 * Starts `postgres:17` with two roles: `deepbots_owner` (owns the `deepbots` database and runs
 * migrations) and `deepbots_app` (the application). Passwords are generated per container and
 * never printed. Durability is off: the container is thrown away.
 */
export async function startPostgres(): Promise<TestPostgres> {
  const docker = new Docker({ socketPath: resolveDockerSocket() });
  await pullIfMissing(docker, POSTGRES_IMAGE);
  const superPass = secret();
  const ownerPass = secret();
  const appPass = secret();
  const container = await docker.createContainer({
    Image: POSTGRES_IMAGE,
    Env: [`POSTGRES_PASSWORD=${superPass}`],
    Cmd: ["postgres", "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"],
    ExposedPorts: { "5432/tcp": {} },
    HostConfig: { AutoRemove: true, PortBindings: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "" }] } },
    Labels: { "deepbots.test": "postgres" },
  });
  const stop = async () => {
    await container.stop({ t: 1 }).catch(() => undefined);
  };
  try {
    await container.start();
    const info = await container.inspect();
    const port = info.NetworkSettings.Ports["5432/tcp"]?.[0]?.HostPort;
    if (!port) throw new Error("postgres container has no published port");
    const at = (user: string, pass: string, db: string) => `postgres://${user}:${pass}@127.0.0.1:${port}/${db}`;
    const superUrl = at("postgres", superPass, "postgres");
    await waitReady(superUrl, Date.now() + 60_000);

    const admin = new pg.Client({ connectionString: superUrl });
    await admin.connect();
    try {
      // Generated hex passwords: safe to inline (CREATE ROLE takes no bind parameters).
      await admin.query(`CREATE ROLE ${OWNER_ROLE} LOGIN CREATEROLE PASSWORD '${ownerPass}'`);
      await admin.query(`CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${appPass}'`);
      // The owner sets the app role's timeouts in the migration: it needs ADMIN on that role,
      // without becoming a member that inherits or switches to it.
      await admin.query(`GRANT ${APP_ROLE} TO ${OWNER_ROLE} WITH ADMIN OPTION, INHERIT FALSE, SET FALSE`);
      await admin.query(`CREATE DATABASE deepbots OWNER ${OWNER_ROLE}`);
    } finally {
      await admin.end();
    }

    let n = 0;
    return {
      url: at(APP_ROLE, appPass, "deepbots"),
      migrateUrl: at(OWNER_ROLE, ownerPass, "deepbots"),
      superUrl,
      cloneDatabase: async () => {
        n += 1;
        const name = `deepbots_t${n}`;
        const c = new pg.Client({ connectionString: superUrl });
        await c.connect();
        try {
          await c.query(`CREATE DATABASE ${name} TEMPLATE deepbots OWNER ${OWNER_ROLE}`);
        } finally {
          await c.end();
        }
        return {
          url: at(APP_ROLE, appPass, name),
          migrateUrl: at(OWNER_ROLE, ownerPass, name),
          drop: async () => {
            const d = new pg.Client({ connectionString: superUrl });
            await d.connect();
            try {
              await d.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
            } finally {
              await d.end();
            }
          },
        };
      },
      stop,
    };
  } catch (e) {
    await stop();
    throw e;
  }
}
