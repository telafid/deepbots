import { describe, expect, it } from "vitest";
import { feedLagState } from "./feedLag.ts";

describe("feedLagState", () => {
  it("an unknown lag is shown as unknown, not healthy", () => {
    expect(feedLagState({ lagMs: null })).toBe("unknown");
    expect(feedLagState({ lagMs: 0 })).toBe("ok");
    expect(feedLagState({ lagMs: 30_001 })).toBe("late");
  });
});
