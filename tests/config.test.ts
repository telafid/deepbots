import { describe, expect, it } from "vitest";
import { staticSecrets } from "../src/bots/factory.ts";
import { SecretError, loadConfig, oauthKeySecrets, resolveDockerSocket, resolveSecret } from "../src/config/env.ts";

describe("resolveSecret", () => {
  it("resolves a secret ref from env", () => {
    expect(resolveSecret("secret:GITHUB_TOKEN", { GITHUB_TOKEN: "x" })).toBe("x");
  });
  it("rejects malformed refs and missing values", () => {
    expect(() => resolveSecret("GITHUB_TOKEN", { GITHUB_TOKEN: "x" })).toThrow(SecretError);
    expect(() => resolveSecret("secret:lower", { lower: "x" })).toThrow(SecretError);
    expect(() => resolveSecret("secret:GITHUB_TOKEN", {})).toThrow(SecretError);
    expect(() => resolveSecret("secret:GITHUB_TOKEN", { GITHUB_TOKEN: "" })).toThrow(SecretError);
  });
});

describe("loadConfig", () => {
  it("applies defaults", () => {
    const c = loadConfig({});
    expect(c.openaiBaseUrl).toBe("https://ollama.com/v1");
    expect(c.architectRequireApproval).toBe(true);
    expect(c.otlpEndpoint).toBe("http://localhost:4318");
    expect(c.dbPath.startsWith(c.dataDir)).toBe(true);
    expect(c.apiHost).toBe("127.0.0.1");
  });
  it("reads DEEPBOTS_API_HOST", () => {
    expect(loadConfig({ DEEPBOTS_API_HOST: "0.0.0.0" }).apiHost).toBe("0.0.0.0");
  });
  it("reads DEEPBOTS_MAX_STEPS, default 50", () => {
    expect(loadConfig({}).maxSteps).toBe(50);
    expect(loadConfig({ DEEPBOTS_MAX_STEPS: "150" }).maxSteps).toBe(150);
    expect(loadConfig({ DEEPBOTS_MAX_STEPS: "abc" }).maxSteps).toBe(50);
    expect(loadConfig({ DEEPBOTS_MAX_STEPS: "0" }).maxSteps).toBe(50);
  });
  it("DEEPBOTS_ROLE defaults to all and rejects other values", () => {
    expect(loadConfig({}).role).toBe("all");
    expect(loadConfig({ DEEPBOTS_ROLE: "api" }).role).toBe("api");
    expect(loadConfig({ DEEPBOTS_ROLE: "worker" }).role).toBe("worker");
    expect(() => loadConfig({ DEEPBOTS_ROLE: "admin" })).toThrow(/DEEPBOTS_ROLE/);
  });
  it("reads the database urls and the replica id", () => {
    const c = loadConfig({});
    expect(c.databaseUrl).toBe("");
    expect(c.databaseMigrateUrl).toBe("");
    expect(c.replicaId).toMatch(/:\d+$/);
    expect(loadConfig({ DEEPBOTS_REPLICA_ID: "r-1", DEEPBOTS_DATABASE_URL: "sqlite:x.db" })).toMatchObject({ replicaId: "r-1", databaseUrl: "sqlite:x.db" });
  });
  it("parses ARCHITECT_REQUIRE_APPROVAL=false", () => {
    expect(loadConfig({ ARCHITECT_REQUIRE_APPROVAL: "false" }).architectRequireApproval).toBe(false);
  });
});

describe("resolveDockerSocket", () => {
  it("strips unix:// from DOCKER_HOST", () => {
    expect(resolveDockerSocket({ DOCKER_HOST: "unix:///tmp/d.sock" })).toBe("/tmp/d.sock");
  });
});

describe("OAuth settings", () => {
  it("reads DEEPBOTS_OAUTH_KEY as 32 bytes, empty gives null", () => {
    expect(loadConfig({ DEEPBOTS_OAUTH_KEY: "ab".repeat(32) }).oauthKey?.length).toBe(32);
    expect(loadConfig({}).oauthKey).toBeNull();
    expect(loadConfig({ DEEPBOTS_OAUTH_KEY: "" }).oauthKey).toBeNull();
  });
  it("rejects a key that is not 64 hex chars", () => {
    const msg = "DEEPBOTS_OAUTH_KEY inválido: use 64 caracteres hexadecimais";
    expect(() => loadConfig({ DEEPBOTS_OAUTH_KEY: "ab" })).toThrow(msg);
    expect(() => loadConfig({ DEEPBOTS_OAUTH_KEY: "zz".repeat(32) })).toThrow(msg);
  });
  it("defaults publicUrl and strips one trailing slash", () => {
    expect(loadConfig({}).publicUrl).toBe("http://localhost:8787");
    expect(loadConfig({ DEEPBOTS_API_PORT: "9000" }).publicUrl).toBe("http://localhost:9000");
    expect(loadConfig({ DEEPBOTS_PUBLIC_URL: "https://bots.example.com/" }).publicUrl).toBe("https://bots.example.com");
  });
});

describe("OAuth key masking", () => {
  it("lists the key in both casings, nothing when unset", () => {
    const hex = "ab".repeat(32);
    expect(oauthKeySecrets(loadConfig({ DEEPBOTS_OAUTH_KEY: hex }).oauthKey)).toEqual([hex, hex.toUpperCase()]);
    expect(oauthKeySecrets(null)).toEqual([]);
  });
  it("is in the static masking list", () => {
    const hex = "ab".repeat(32);
    const list = staticSecrets(loadConfig({ DEEPBOTS_OAUTH_KEY: hex }), {});
    expect(list).toContain(hex);
    expect(list).toContain(hex.toUpperCase());
    expect(staticSecrets(loadConfig({}), {})).not.toContain(null);
  });
});
