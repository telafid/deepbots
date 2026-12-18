import { describe, expect, it } from "vitest";
import { SkillConflictError, StoreError } from "../../src/store/errors.ts";
import { parseFeedCursor } from "../../src/store/port.ts";
import { BOT_ID, claimKey } from "../../src/store/types.ts";

describe("store port module", () => {
  it("SkillConflictError is a StoreError", () => {
    expect(new SkillConflictError("x")).toBeInstanceOf(StoreError);
  });

  it("claim keys and bot ids", () => {
    expect(claimKey("a", 120_000)).toBe("a:2");
    expect(BOT_ID.test("bot-1")).toBe(true);
  });

  it("parseFeedCursor refuses an old numeric cursor on Postgres and out-of-range values", () => {
    expect(parseFeedCursor("postgres", "812.3")).toBe("812.3");
    expect(parseFeedCursor("postgres", "17")).toBeNull();
    expect(parseFeedCursor("postgres", "18446744073709551616.1")).toBeNull();
    expect(parseFeedCursor("postgres", "1.9223372036854775808")).toBeNull();
    expect(parseFeedCursor("sqlite", "17")).toBe("17");
    expect(parseFeedCursor("sqlite", "17.0")).toBeNull();
  });
});
