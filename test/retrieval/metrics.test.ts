import { describe, expect, it } from "vitest";
import { bootstrapInterval, distinctDocs, ndcgAtK, pairedComparison, recallAtK } from "../../evals/retrieval/metrics.ts";
import { collapseByDocument } from "../../src/retrieval/store.ts";
import type { SearchHit } from "../../src/retrieval/types.ts";

describe("retrieval metrics", () => {
  it("credits each relevant document once, at its first position", () => {
    expect(ndcgAtK(["a", "a", "b"], ["a"], 10)).toBe(1);
    expect(ndcgAtK(["x", "a"], ["a"], 10)).toBeCloseTo(1 / Math.log2(3), 6);
    expect(ndcgAtK(["a", "a", "b"], ["a", "b"], 10)).toBeCloseTo((1 + 1 / Math.log2(4)) / (1 + 1 / Math.log2(3)), 6);
    expect(recallAtK(["a", "a", "a", "a", "a", "b"], ["a", "b"], 5)).toBe(0.5);
    expect(distinctDocs(["a", "a", "b", "a", "c"], 5)).toBe(3);
  });

  it("gives a stable interval and a paired verdict", () => {
    const values = [1, 0, 1, 1, 0, 1, 1, 0.5, 1, 0];
    expect(bootstrapInterval(values)).toEqual(bootstrapInterval(values));
    const [lo, hi] = bootstrapInterval(values);
    expect(lo).toBeLessThan(0.65);
    expect(hi).toBeGreaterThan(0.65);
    expect(pairedComparison([0, 0, 0, 0, 0, 0, 0, 0, 0, 0], [1, 1, 1, 1, 1, 1, 1, 1, 1, 0])).toMatchObject({ better: 9, worse: 0, same: 1, clear: true });
    expect(pairedComparison([1, 0, 1, 0], [0, 1, 0, 1])).toMatchObject({ better: 2, worse: 2, clear: false });
  });

  it("collapses hits to the best chunk of each document", () => {
    const hit = (id: string, docPath: string) => ({ id, docPath }) as SearchHit;
    expect(collapseByDocument([hit("a#1", "a"), hit("a#2", "a"), hit("b#1", "b"), hit("c#1", "c")], 2).map((h) => h.id)).toEqual(["a#1", "b#1"]);
  });
});
