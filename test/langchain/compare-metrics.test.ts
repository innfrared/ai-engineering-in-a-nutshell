import { describe, expect, it } from "vitest";
import { checkAnswer, compareOn, isAbstention, mergeQuestionSets, normalizeReport, summarise, unstable, type Row } from "../../evals/langchain/metrics.ts";

const sources = [
  { n: 1, docPath: "learn/a.md" },
  { n: 2, docPath: "learn/b.md" },
];

describe("langchain comparison checks", () => {
  it("scores retrieval and citations on an answerable question", () => {
    const r = checkAnswer({ expectedSources: ["learn/b.md", "learn/c.md"] }, "Use b [2]. Also [1, 7].", sources, 5);
    expect(r).toEqual({ hit: 1, recall: 0.5, cites: 1, citedExpected: 1, invalidCitations: 1, abstained: 0, abstainOk: 1 });
  });

  it("leaves retrieval unscored on an unanswerable question and expects an abstention", () => {
    const answered = checkAnswer({ expectedSources: [] }, "You can use useTeleport [1].", sources, 5);
    expect(answered).toMatchObject({ hit: null, recall: null, citedExpected: null, abstained: 0, abstainOk: 0 });
    const abstained = checkAnswer({ expectedSources: [] }, "The sources do not cover how to do that.", sources, 5);
    expect(abstained).toMatchObject({ abstained: 1, abstainOk: 1 });
    // Abstaining on an answerable question is wrong too.
    expect(checkAnswer({ expectedSources: ["learn/a.md"] }, "The provided documentation doesn't mention this.", sources, 5).abstainOk).toBe(0);
  });

  it("recognises the usual ways of saying the sources do not cover a question", () => {
    for (const a of ["The sources don't contain information about that.", "The provided documentation does not mention a useTeleport Hook.", "I don't know based on these passages."]) expect(isAbstention(a), a).toBe(true);
    expect(isAbstention("Use useRef for that [1].")).toBe(false);
  });

  it("merges the golden and retrieval sets without asking the same question twice", () => {
    const q = mergeQuestionSets(
      [{ id: "g01", category: "concept", question: "How do refs work?", expectedSources: ["a.md"], reference: "r" }],
      [
        { id: "q01", query: "How do refs work", kind: "paraphrase", relevant: ["a.md"] },
        { id: "q02", query: "What is useId?", kind: "identifier", relevant: ["b.md"] },
      ],
    );
    expect(q.map((x) => [x.id, x.set, x.category])).toEqual([
      ["g01", "golden", "concept"],
      ["q02", "retrieval", "identifier"],
    ]);
  });
});

const row = (id: string, implementation: string, trial: number, hit: number | null, extra: Partial<Row> = {}): Row => ({
  id,
  implementation,
  trial,
  hit,
  recall: hit,
  faithfulness: 1,
  cites: 1,
  citedExpected: hit,
  invalidCitations: 0,
  abstained: 0,
  abstainOk: 1,
  latencyMs: 1,
  llmCalls: 1,
  costUSD: 0,
  ...extra,
});

describe("langchain comparison statistics", () => {
  const rows = [
    row("q1", "hand-written", 1, 1),
    row("q1", "hand-written", 2, 1),
    row("q1", "langchain", 1, 1),
    row("q1", "langchain", 2, 0),
    row("q2", "hand-written", 1, 0),
    row("q2", "langchain", 1, 1),
    row("u1", "hand-written", 1, null),
    row("u1", "langchain", 1, null),
  ];

  it("averages runs per question first, skips questions without a value, and pairs the implementations", () => {
    expect(summarise(rows, "langchain", (r) => r.hit)).toMatchObject({ mean: 0.75, n: 2 });
    const c = compareOn(rows, "hand-written", "langchain", (r) => r.hit);
    expect(c).toMatchObject({ n: 2, better: 1, worse: 1 });
    expect(c.meanDiff).toBeCloseTo(0.25);
    expect(unstable(rows, "langchain", (r) => r.hit)).toEqual(["q1"]);
  });

  it("reads the first result format as one run with question text from the dataset", () => {
    const legacy = {
      generator: "local:m",
      judge: "local:j",
      tracing: false,
      results: [{ implementation: "hand-written", rows: [{ id: "g01", hit: 1, recall: 1, faithfulness: 1, citedExpected: 1, invalidCitations: 0, latencyMs: 1, llmCalls: 1, costUSD: 0, answer: "Use a ref [1]." }] }],
    };
    const r = normalizeReport(legacy, [{ id: "g01", set: "golden", category: "concept", question: "Refs?", expectedSources: ["a.md"] }]);
    expect(r).toMatchObject({ version: 2, trials: 1, legacy: true, questions: [{ id: "g01", question: "Refs?" }] });
    expect(r.rows[0]).toMatchObject({ trial: 1, cites: 1, abstained: 0, abstainOk: 1 });
  });
});
