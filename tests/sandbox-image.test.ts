import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import globalSetup, { botUid } from "./global-setup.ts";

/** The real setup against a fake engine on a unix socket and a fake `docker` CLI: no Docker needed. */
describe("sandbox image global setup", () => {
  let dir: string;
  let engine: Server | undefined;
  const builds = () => (existsSync(join(dir, "builds")) ? readFileSync(join(dir, "builds"), "utf8") : "");

  const startEngine = async (imageStatus: number) => {
    engine = createServer((req, res) => {
      const ping = req.url!.endsWith("/_ping");
      res.writeHead(ping ? 200 : imageStatus, { "content-type": ping ? "text/plain" : "application/json" });
      res.end(ping ? "OK" : JSON.stringify({ message: "fake engine" }));
    });
    await new Promise<void>((r) => engine!.listen(join(dir, "docker.sock"), r));
  };
  const fakeCli = (exitCode: number) =>
    writeFileSync(join(dir, "docker"), `#!/bin/sh\necho "$DOCKER_CONTEXT$DOCKER_HOST $*" >> "${dir}/builds"\nexit ${exitCode}\n`, { mode: 0o755 });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "deepbots-img-"));
    vi.stubEnv("DOCKER_HOST", `unix://${join(dir, "docker.sock")}`);
    vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
    fakeCli(0);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((r) => (engine ? engine.close(() => r()) : r()));
    engine = undefined;
  });

  it("builds the missing image on the engine the suites use", async () => {
    vi.stubEnv("DOCKER_CONTEXT", "remote"); // the CLI prefers it over DOCKER_HOST
    await startEngine(404);
    await globalSetup();
    expect(builds()).toBe(
      `unix://${join(dir, "docker.sock")} build -t deepbots-sandbox:dev src/sandbox --build-arg BOT_UID=${botUid()}\n`,
    );
  });

  it("reuses an image that already exists", async () => {
    await startEngine(200);
    await globalSetup();
    expect(builds()).toBe("");
  });

  it("does nothing when Docker does not answer", async () => {
    await globalSetup();
    expect(builds()).toBe("");
  });

  it("fails the run when the build fails", async () => {
    await startEngine(404);
    fakeCli(7);
    await expect(globalSetup()).rejects.toThrow("sandbox:build");
  });

  it("does not take an engine error for a missing image", async () => {
    await startEngine(500);
    await expect(globalSetup()).rejects.toThrow("fake engine");
    expect(builds()).toBe("");
  });

  it("matches the host user on Linux only, and never root or a system uid", () => {
    expect(botUid("linux", 1001)).toBe(1001);
    expect(botUid("linux", 0)).toBe(1000);
    expect(botUid("darwin", 501)).toBe(1000);
  });
});
