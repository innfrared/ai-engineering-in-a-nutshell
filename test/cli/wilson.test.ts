import { describe, expect, it } from "vitest";
import { wilson } from "../../evals/terminal.ts";

describe("wilson", () => {
  it("gives a non-zero upper bound for 0/n and matches known values", () => {
    const [lo, hi] = wilson(0, 5);
    expect(lo).toBe(0);
    expect(hi).toBeCloseTo(0.434, 3);
    const [lo2, hi2] = wilson(14, 40);
    expect(lo2).toBeCloseTo(0.221, 3);
    expect(hi2).toBeCloseTo(0.505, 3);
  });
});
