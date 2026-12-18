import { describe, expect, it } from "vitest";
import { memStore } from "./helpers/store.ts";

const entry = {
  ts: new Date().toISOString(),
  botId: null,
  runId: null,
  actor: "operator" as const,
  initiator: "manual" as const,
  kind: "grant" as const,
};

// The append-only guard and the reopen of a file database live in tests/store/ (the contract's
// tryMutateAudit and the SQLite migration cases).
describe("store", () => {
  it("audit keeps the args it appended", async () => {
    const { store } = memStore();
    const seq = await store.audit.append({ ...entry, args: { a: 1 } });
    expect(seq).toBe(1);
    expect((await store.audit.list({}))[0]?.args).toEqual({ a: 1 });
  });

  it("claims one slot per automation per minute", async () => {
    const { store } = memStore();
    const t = 1_700_000_000_000;
    expect(await store.automationRuns.claim("a1", t)).toBe(true);
    expect(await store.automationRuns.claim("a1", t + 30_000)).toBe(false);
    expect(await store.automationRuns.claim("a1", t + 60_000)).toBe(true);
  });

  it("lists grants sorted", async () => {
    const { store } = memStore();
    await store.bots.create({ name: "b", purpose: "p", systemPrompt: "s", model: "m" });
    const id = (await store.bots.list())[0]!.id;
    await store.grants.add(id, ["z.tool", "a.tool"], "operator");
    expect(await store.grants.list(id)).toEqual(["a.tool", "z.tool"]);
    await store.grants.remove(id, ["z.tool"]);
    expect(await store.grants.list(id)).toEqual(["a.tool"]);
  });

  it("scopes, policy and tokens", async () => {
    const { store } = memStore();
    await store.secretScopes.add("S", "mcp:m1");
    expect(await store.secretScopes.allowed("S", "mcp:m1")).toBe(true);
    expect(await store.secretScopes.allowed("S", "mcp:m2")).toBe(false);
    await store.globalPolicy.add("host.exec");
    expect(await store.globalPolicy.denies()).toEqual(["host.exec"]);
    await store.globalPolicy.remove("host.exec");
    expect(await store.globalPolicy.denies()).toEqual([]);
    const b = await store.bots.create({ name: "b", purpose: "p", systemPrompt: "s", model: "m" });
    const tok = await store.mcpTokens.issue(b.id);
    expect(await store.mcpTokens.botFor(tok)).toBe(b.id);
  });
});
