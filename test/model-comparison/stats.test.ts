import { describe, expect, it } from "vitest";
import type { PairVerdict } from "../../evals/model-comparison/judge.ts";
import { checkRate, flaky, judgeScore, judgeVsChecks, paired, sideStat, tally, toItems, type DatasetItem, type Report, type Sample, type Summary } from "../../evals/model-comparison/stats.ts";

const summary: Summary = { ttftMs: 50, latencyMs: 1000, latencyRangeMs: [900, 1100], tokensPerSecond: 20, outputTokens: 20, costUSD: 0 };
const sample = (text: string): Sample => ({ text, ttftMs: 50, latencyMs: 1000, tokensPerSecond: 20, outputTokens: 20, costUSD: 0 });
const dataset: DatasetItem[] = [
  { id: "p1", category: "factual", prompt: "Capital of France?", reference: "Paris", checks: [{ type: "includes", pattern: "Paris" }] },
  { id: "p2", category: "format", prompt: "Say yes", reference: "yes", checks: [{ type: "matches", pattern: "^yes$" }] },
];
const verdict = (winner: PairVerdict["winner"], local?: number, hosted?: number): PairVerdict => ({
  winner,
  consistent: true,
  reasons: ["", ""],
  ...(local !== undefined && { grades: { local, hosted: hosted! } }),
  costUSD: 0,
});

describe("model-comparison stats", () => {
  it("reads a result saved before categories, repeats and checks: one sample per side, checks re-run from the dataset", () => {
    const old: Report = {
      runs: 3,
      models: { local: "local:a", hosted: "hosted:b", judge: "hosted:c" },
      rows: [{ id: "p1", summary: { local: summary, hosted: summary }, verdict: verdict("hosted"), answers: { local: "It is Lyon.", hosted: "Paris." } }],
    };
    const [item] = toItems(old, dataset);
    expect(item).toMatchObject({ category: "factual", prompt: "Capital of France?", reference: "Paris" });
    expect(item!.samples.local).toHaveLength(1);
    expect(checkRate(item!, "local")).toBe(0);
    expect(checkRate(item!, "hosted")).toBe(1);
    // Verdicts saved before grades give no judge score, only the winner.
    expect(judgeScore(item!, "hosted")).toBeNull();
    expect(tally([item!])).toMatchObject({ hosted: 1, local: 0, tie: 0, total: 1 });
  });

  it("scores every run, grades on a 0–1 scale, and compares local with hosted on the same prompts", () => {
    const report: Report = {
      runs: 2,
      models: { local: "local:a", hosted: "hosted:b", judge: "hosted:c" },
      rows: [
        {
          id: "p1",
          summary: { local: summary, hosted: summary },
          verdict: null,
          verdicts: [verdict("hosted", 1, 2), verdict("tie", 2, 2)],
          answers: { local: "Lyon", hosted: "Paris" },
          samples: { local: [sample("Lyon"), sample("Paris")], hosted: [sample("Paris"), sample("Paris")] },
        },
        {
          id: "p2",
          summary: { local: summary, hosted: summary },
          verdict: null,
          verdicts: [verdict("local", 2, 0)],
          answers: { local: "yes", hosted: "Yes!" },
          samples: { local: [sample("yes"), sample("yes")], hosted: [sample("Yes!"), sample("yes")] },
        },
      ],
    };
    const items = toItems(report, dataset);
    expect(checkRate(items[0]!, "local")).toBe(0.5);
    expect(judgeScore(items[0]!, "local")).toBe(0.75);
    expect(flaky(items, "local").map((i) => i.id)).toEqual(["p1"]);
    expect(flaky(items, "hosted").map((i) => i.id)).toEqual(["p2"]);
    expect(sideStat(items, "hosted", checkRate)).toMatchObject({ mean: 0.75, n: 2 });
    const p = paired(items, judgeScore)!;
    expect(p).toMatchObject({ n: 2, better: 1, worse: 1 });
    expect(p.meanDiff).toBeCloseTo(((1 - 0.75) + (0 - 1)) / 2);
    // Run 1 of p2: hosted "Yes!" fails the check and the judge said wrong; local passes and got full marks.
    // Run 1 of p1: local "Lyon" fails the check while the judge gave it partial — no disagreement.
    expect(judgeVsChecks(items)).toEqual({ both: 6, lenient: [], harsh: [] });
  });

  it("flags answers where the judge and the checks disagree", () => {
    const report: Report = {
      runs: 1,
      models: { local: "local:a", hosted: "hosted:b", judge: "hosted:c" },
      rows: [
        {
          id: "p2",
          summary: { local: summary, hosted: summary },
          verdict: null,
          verdicts: [verdict("tie", 2, 0)],
          answers: { local: "Yes.", hosted: "yes" },
          samples: { local: [sample("Yes.")], hosted: [sample("yes")] },
        },
      ],
    };
    expect(judgeVsChecks(toItems(report, dataset))).toEqual({ both: 2, lenient: ["p2/local"], harsh: ["p2/hosted"] });
  });
});
