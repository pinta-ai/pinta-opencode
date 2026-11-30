import { describe, it, expect } from "vitest";
import { truncate, MAX_BYTES } from "@pinta-ai/core";

describe("truncate", () => {
  it("returns short input unchanged", () => {
    expect(truncate("short")).toBe("short");
  });

  it("truncates and annotates oversize input", () => {
    const big = "x".repeat(MAX_BYTES + 50);
    const out = truncate(big);
    expect(out).toContain(`…[TRUNCATED:${MAX_BYTES + 50}]`);
    expect(out.length).toBeLessThan(big.length);
  });
});
