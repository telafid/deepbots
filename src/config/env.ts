import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";

/** What one process does: `all` serves the API and runs bots; `api` and `worker` split them (phase 3). */
export type Role = "all" | "api" | "worker";
const ROLES: readonly Role[] = ["all", "api", "worker"];

export interface Config {
  dataDir: string;
  /** Default SQLite file when `databaseUrl` is empty. */
  dbPath: string;
  /** `DEEPBOTS_DATABASE_URL`: empty or `sqlite:<path>` for SQLite, `postgres://…` for Postgres. Default "". */
  databaseUrl: string;
  /** `DEEPBOTS_DATABASE_MIGRATE_URL`: the schema owner's connection, used only by migrations. Default "". */
  databaseMigrateUrl: string;
  /** `DEEPBOTS_ROLE`, default `all`. */
  role: Role;
  /** `DEEPBOTS_REPLICA_ID`, default `<hostname>:<pid>`. */
  replicaId: string;
  modelName: string;
  openaiBaseUrl: string;
  apiToken: string;
  apiPort: number;
  /** Interface the operator API binds to. Default 127.0.0.1. */
  apiHost: string;
  mcpPort: number;
  dockerSocket: string;
  sandboxImage: string;
  architectRequireApproval: boolean;
  otlpEndpoint: string;
  /** Step budget of one run (bot or architect). LangGraph recursionLimit is twice this. */
  maxSteps: number;
  /** Inbound hook requests accepted per automation per minute (`DEEPBOTS_HOOK_RATE_PER_MIN`). Default 30. */
  hookRatePerMin: number;
  /** Chromium binary for `browser:` tools (`DEEPBOTS_BROWSER_PATH`). Empty: the Playwright cache. */
  browserExecutablePath?: string;
  /** `DEEPBOTS_BROWSER_HEADLESS`, default true. */
  browserHeadless?: boolean;
  /** `DEEPBOTS_OAUTH_KEY`: 64 hex chars (32 bytes) that seal OAuth tokens at rest. Empty: `null`, OAuth login is off. */
  oauthKey: Buffer | null;
  /** `DEEPBOTS_PUBLIC_URL`, no trailing slash. Default `http://localhost:<apiPort>`. The OAuth redirect URI is `<publicUrl>/oauth/callback`. */
  publicUrl: string;
}

export class SecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretError";
  }
}

export const SECRET_REF = /^secret:([A-Z0-9_]+)$/;

/**
 * A header value that holds a secret: `secret:NAME`, optionally after an auth scheme
 * (`Bearer secret:NAME`, `token secret:NAME`, `Basic secret:NAME`). APIs such as GitHub ignore
 * an Authorization header without a scheme. Group 1 is the scheme, group 2 the secret ref.
 */
export const SECRET_HEADER = /^(?:(Bearer|token|Basic) )?(secret:[A-Z0-9_]+)$/;

/** Resolve a `secret:<NAME>` reference against env. Never returns a ref's own text. */
export function resolveSecret(ref: string, env: NodeJS.ProcessEnv = process.env): string {
  const m = SECRET_REF.exec(ref);
  if (!m) throw new SecretError(`Invalid secret ref "${ref}": expected secret:<NAME> with NAME matching [A-Z0-9_]+`);
  const value = env[m[1]!];
  if (value === undefined || value === "") throw new SecretError(`Secret ${m[1]} is not set`);
  return value;
}

/**
 * The password of a database url, for masking: as written in the url, decoded and re-encoded,
 * without repeats. Empty, unparsable or password-less urls give none; values under 4 characters
 * are dropped (masking them would mangle ordinary text).
 */
export function databaseSecrets(url: string): string[] {
  if (!url) return [];
  let raw: string;
  try {
    raw = new URL(url).password;
  } catch {
    return [];
  }
  if (!raw) return [];
  const out = new Set([raw]);
  try {
    const decoded = decodeURIComponent(raw);
    out.add(decoded);
    out.add(encodeURIComponent(decoded));
  } catch { /* malformed escape: the raw form is still masked */ }
  return [...out].filter((v) => v.length >= 4);
}

/** The OAuth key as text, for masking: lower and upper case hex (the parser accepts both). None when unset. */
export function oauthKeySecrets(key: Buffer | null): string[] {
  if (!key) return [];
  const hex = key.toString("hex");
  return [hex, hex.toUpperCase()];
}

export function resolveDockerSocket(env: NodeJS.ProcessEnv = process.env): string {
  const host = env.DOCKER_HOST;
  if (host) return host.replace(/^unix:\/\//, "");
  const home = homedir();
  const candidates = [
    "/var/run/docker.sock",
    join(home, ".orbstack/run/docker.sock"),
    join(home, ".docker/run/docker.sock"),
  ];
  return candidates.find((p) => existsSync(p)) ?? candidates[0]!;
}

function parseBool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === "") return fallback;
  return !["false", "0", "no", "off"].includes(v.trim().toLowerCase());
}

function parsePositiveInt(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return v && Number.isInteger(n) && n > 0 ? n : fallback;
}

function parsePort(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return v && Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
}

function parseOauthKey(v: string | undefined): Buffer | null {
  if (v === undefined || v === "") return null;
  if (!/^[0-9a-fA-F]{64}$/.test(v)) throw new Error("DEEPBOTS_OAUTH_KEY inválido: use 64 caracteres hexadecimais");
  return Buffer.from(v, "hex");
}

function parseRole(v: string | undefined): Role {
  if (v === undefined || v === "") return "all";
  if ((ROLES as readonly string[]).includes(v)) return v as Role;
  throw new Error(`DEEPBOTS_ROLE inválido: use ${ROLES.join(", ")}`);
}

/** Ollama Cloud, OpenAI compatible. Any other OpenAI-compatible endpoint goes in `OPENAI_BASE_URL`. */
export const DEFAULT_OPENAI_BASE_URL = "https://ollama.com/v1";

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = resolve(env.DEEPBOTS_DATA_DIR || "data");
  const apiPort = parsePort(env.DEEPBOTS_API_PORT, 8787);
  return {
    dataDir,
    dbPath: join(dataDir, "deepbots.db"),
    databaseUrl: env.DEEPBOTS_DATABASE_URL ?? "",
    databaseMigrateUrl: env.DEEPBOTS_DATABASE_MIGRATE_URL ?? "",
    role: parseRole(env.DEEPBOTS_ROLE),
    replicaId: env.DEEPBOTS_REPLICA_ID || `${hostname()}:${process.pid}`,
    modelName: env.MODEL_NAME ?? "",
    openaiBaseUrl: env.OPENAI_BASE_URL || DEFAULT_OPENAI_BASE_URL,
    apiToken: env.DEEPBOTS_API_TOKEN ?? "",
    apiPort,
    apiHost: env.DEEPBOTS_API_HOST || "127.0.0.1",
    mcpPort: parsePort(env.DEEPBOTS_MCP_PORT, 8788),
    dockerSocket: resolveDockerSocket(env),
    sandboxImage: env.DEEPBOTS_SANDBOX_IMAGE || "deepbots-sandbox:dev",
    architectRequireApproval: parseBool(env.ARCHITECT_REQUIRE_APPROVAL, true),
    otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT || "http://localhost:4318",
    maxSteps: parsePositiveInt(env.DEEPBOTS_MAX_STEPS, 50),
    hookRatePerMin: parsePositiveInt(env.DEEPBOTS_HOOK_RATE_PER_MIN, 30),
    browserExecutablePath: env.DEEPBOTS_BROWSER_PATH ?? "",
    browserHeadless: parseBool(env.DEEPBOTS_BROWSER_HEADLESS, true),
    oauthKey: parseOauthKey(env.DEEPBOTS_OAUTH_KEY),
    publicUrl: (env.DEEPBOTS_PUBLIC_URL || `http://localhost:${apiPort}`).replace(/\/$/, ""),
  };
}

/** The process env, for modules that need to pass it on (host actions, MCP headers). Only `src/config/` reads it. */
export function runtimeEnv(): NodeJS.ProcessEnv {
  return process.env;
}

/** Loads `.env` into the process env when the file exists. Values already set win. */
export function loadDotEnv(path = ".env"): void {
  if (existsSync(path)) process.loadEnvFile(path);
}

export type CliConfig = { url: string; token: string };

/** CLI settings: `DEEPBOTS_URL` (default `http://localhost:<apiPort>`) and the operator token. */
export function loadCliConfig(env: NodeJS.ProcessEnv = process.env): CliConfig {
  const url = env.DEEPBOTS_URL || `http://localhost:${parsePort(env.DEEPBOTS_API_PORT, 8787)}`;
  return { url: url.replace(/\/+$/, ""), token: env.DEEPBOTS_API_TOKEN ?? "" };
}
