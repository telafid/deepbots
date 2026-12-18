import { mkdirSync, mkdtempSync, existsSync, lstatSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PathError,
  ensureWorkspace,
  removeEscapingSymlinks,
  resolveInBotRoot,
} from "../src/workspace/workspace.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "deepbots-ws-"));

describe("ensureWorkspace", () => {
  it("creates a 0700 dir and returns the real path", async () => {
    const root = await ensureWorkspace(tmp(), "bot-a");
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(root.endsWith(join("bots", "bot-a", "workspace"))).toBe(true);
  });
  it("rejects invalid bot ids", async () => {
    const dir = tmp();
    await expect(ensureWorkspace(dir, "../x")).rejects.toThrow();
    await expect(ensureWorkspace(dir, "UPPER")).rejects.toThrow();
    await expect(ensureWorkspace(dir, "")).rejects.toThrow();
    await expect(ensureWorkspace(dir, "a".repeat(41))).rejects.toThrow();
  });
});

describe("resolveInBotRoot", () => {
  it("maps /workspace paths even when parents do not exist", async () => {
    const root = await ensureWorkspace(tmp(), "bot-a");
    expect(await resolveInBotRoot(root, "/workspace/a/b.txt")).toBe(join(root, "a/b.txt"));
    expect(await resolveInBotRoot(root, "a/b.txt")).toBe(join(root, "a/b.txt"));
  });
  it("allows /workspace alone as the root", async () => {
    const root = await ensureWorkspace(tmp(), "bot-a");
    expect(await resolveInBotRoot(root, "/workspace")).toBe(root);
    expect(await resolveInBotRoot(root, "/workspace/")).toBe(root);
  });
  it("rejects .. and absolute paths with invalid_path", async () => {
    const root = await ensureWorkspace(tmp(), "bot-a");
    for (const p of ["../other/x", "/etc/passwd", "/workspace/../x", "/workspacex/a", "a/../../x", "a\0b"]) {
      await expect(resolveInBotRoot(root, p), p).rejects.toMatchObject({ code: "invalid_path" });
    }
    await expect(resolveInBotRoot(root, "../x")).rejects.toBeInstanceOf(PathError);
  });
  it("rejects a symlink pointing at another bot root", async () => {
    const dir = tmp();
    const root = await ensureWorkspace(dir, "bot-a");
    const other = await ensureWorkspace(dir, "bot-b");
    writeFileSync(join(other, "secret.txt"), "s");
    symlinkSync(other, join(root, "link"));
    await expect(resolveInBotRoot(root, "/workspace/link/secret.txt")).rejects.toMatchObject({
      code: "invalid_path",
    });
  });
  it("rejects a dangling symlink that would escape on write", async () => {
    const dir = tmp();
    const root = await ensureWorkspace(dir, "bot-a");
    symlinkSync(join(dir, "nowhere"), join(root, "dangling"));
    await expect(resolveInBotRoot(root, "dangling/x")).rejects.toMatchObject({ code: "invalid_path" });
    await expect(resolveInBotRoot(root, "dangling")).rejects.toMatchObject({ code: "invalid_path" });
  });
  it("canonicalizes symlinks that stay inside the root", async () => {
    const root = await ensureWorkspace(tmp(), "bot-a");
    mkdirSync(join(root, "a"));
    symlinkSync(join(root, "a"), join(root, "ok"));
    expect(await resolveInBotRoot(root, "ok/f.txt")).toBe(join(root, "a/f.txt"));
  });
});

describe("removeEscapingSymlinks", () => {
  it("deletes escaping links and keeps internal ones", async () => {
    const dir = tmp();
    const root = await ensureWorkspace(dir, "bot-a");
    const other = await ensureWorkspace(dir, "bot-b");
    mkdirSync(join(root, "a"));
    symlinkSync(other, join(root, "link"));
    symlinkSync(join(root, "a"), join(root, "ok"));
    symlinkSync(join(dir, "nowhere"), join(root, "a", "dangling"));
    const removed = await removeEscapingSymlinks(root);
    expect(removed.sort()).toEqual([join(root, "a", "dangling"), join(root, "link")].sort());
    expect(() => lstatSync(join(root, "link"))).toThrow();
    expect(existsSync(join(root, "ok"))).toBe(true);
    expect(existsSync(other)).toBe(true);
  });
});
