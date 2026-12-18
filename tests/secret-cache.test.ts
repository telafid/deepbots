import { afterEach, describe, expect, it, vi } from "vitest";
import { databaseSecrets, loadConfig } from "../src/config/env.ts";
import { openSecretCache } from "../src/main.ts";
import { maskSecrets } from "../src/policy/mask.ts";
import { SecretCache } from "../src/policy/secret-cache.ts";
import type { Store } from "../src/store/port.ts";

describe("SecretCache", () => {
  it("refresh failure keeps the previous list", async () => {
    let fail = false;
    const cache = new SecretCache(async () => {
      if (fail) throw new Error("db down");
      return ["loaded-value-1"];
    }, ["static-value"]);
    await cache.refresh();
    expect(cache.list().sort()).toEqual(["loaded-value-1", "static-value"]);
    fail = true;
    await cache.refresh();
    expect(cache.list().sort()).toEqual(["loaded-value-1", "static-value"]);
  });

  it("remember makes a value maskable before any refresh", async () => {
    const cache = new SecretCache(async () => ["loaded-value-1"], []);
    cache.remember("resolved-value-9");
    expect(maskSecrets("x resolved-value-9 y", cache.list())).toBe("x *** y");
    // A refresh that does not list it keeps it: a live run already holds the value.
    await cache.refresh();
    expect(cache.list()).toContain("resolved-value-9");
  });

  it("database password is masked raw, encoded and decoded", () => {
    const secrets = databaseSecrets("postgres://u:p%40ss%2Fw0rd@h/db");
    expect(maskSecrets("decoded p@ss/w0rd and raw p%40ss%2Fw0rd", secrets)).toBe("decoded *** and raw ***");
    expect(databaseSecrets("")).toEqual([]);
    expect(databaseSecrets("postgres://u@h/db")).toEqual([]);
    expect(databaseSecrets("postgres://u:abc@h/db")).toEqual([]);
    expect(databaseSecrets("sqlite:/tmp/x.db")).toEqual([]);
  });
});

describe("openSecretCache", () => {
  const TOKEN = "api-token-4242";
  const cfg = loadConfig({ DEEPBOTS_API_TOKEN: TOKEN });
  const env = { SCOPED_KEY: "scoped-value-99" };
  let fail = false;
  const store = {
    secretScopes: { names: async () => { if (fail) throw new Error(`db down, token ${TOKEN}`); return ["SCOPED_KEY"]; } },
    mcpServers: { list: async () => [] },
  } as unknown as Store;
  afterEach(() => { fail = false; vi.restoreAllMocks(); });

  it("first load fails, startup refuses with a masked log line", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    fail = true;
    await expect(openSecretCache(store, cfg, env)).rejects.toThrow(/cache de segredos/);
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]![0]);
    expect(line.startsWith("deepbots: secret cache: ")).toBe(true);
    expect(line).not.toContain(TOKEN);
  });

  it("a later load failure is logged and keeps the previous list", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const cache = await openSecretCache(store, cfg, env);
    expect(cache.list()).toContain("scoped-value-99");
    fail = true;
    await cache.refresh();
    expect(cache.list()).toContain("scoped-value-99");
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]![0])).not.toContain(TOKEN);
  });
});
