import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { seal, unseal } from "../src/mcp/oauth/seal.ts";

describe("seal", () => {
  const key = randomBytes(32);
  it("round-trips", () => {
    expect(unseal(key, seal(key, "x"))).toBe("x");
  });
  it("uses a fresh IV each time", () => {
    expect(seal(key, "same")).not.toBe(seal(key, "same"));
  });
  it("rejects a changed ciphertext byte", () => {
    const [v, iv, tag, ct] = seal(key, "secret value").split(".");
    const buf = Buffer.from(ct!, "base64url");
    buf[0] = buf[0]! ^ 1;
    expect(() => unseal(key, [v, iv, tag, buf.toString("base64url")].join("."))).toThrow();
  });
  it("rejects another key", () => {
    expect(() => unseal(randomBytes(32), seal(key, "x"))).toThrow();
  });
});
