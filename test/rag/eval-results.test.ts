import { describe, expect, it } from "vitest";
import { checkAnswer } from "../../evals/rag/checks.ts";
import { compareOn, questionScores, retrievalScores, summarizeFollowUps, summarizeVariant, upgradeReport, type AnswerRun, type GoldenQuestion, type RagReport, type VariantResult } from "../../evals/rag/results.ts";

const questions: GoldenQuestion[] = [
  { id: "g01", question: "q1", category: "paraphrase", expectedSources: ["a.md"] },
  { id: "g02", question: "q2", category: "identifier", expectedSources: ["b.md", "c.md"] },
  { id: "u01", question: "q3", category: "unanswerable", expectedSources: [] },
];

function run(answer: string, retrieved: string[], expected: string[], extra: Partial<AnswerRun> = {}): AnswerRun {
  const { cited, invalid, refused, ...checks } = checkAnswer(answer, retrieved, expected);
  return { repeat: 1, answer, cited, invalidCitations: invalid.length, refused, checks, faithfulness: 1, unsupported: [], correctness: 2, judgeDeclined: refused, ...extra };
}

function variant(name: string, hits: Record<string, string[]>, answers: Record<string, AnswerRun[]>): VariantResult {
  return {
    variant: name,
    options: { k: 5, mode: "hybrid" },
    rows: questions.map((q) => ({ id: q.id, ...retrievalScores(hits[q.id]!, q.expectedSources, 5), retrievalMs: 10, retrieved: hits[q.id], answers: answers[q.id] })),
    followUps: { rows: [{ id: "f01", kind: "follow-up", hit: name === "a" ? 0 : 1, rr: name === "a" ? 0 : 1 }] },
  };
}

describe("RAG eval retrieval scores", () => {
  it("scores hits at k and gives nothing to a question without expected pages", () => {
    expect(retrievalScores(["x.md", "b.md", "b.md"], ["b.md", "c.md"], 5)).toMatchObject({ hit: 1, hit1: 0, recall: 0.5, rr: 0.5 });
    expect(retrievalScores(["x.md", "y.md", "b.md"], ["b.md"], 2)).toMatchObject({ hit: 0, recall: 0 });
    expect(retrievalScores(["x.md"], [], 5)).toEqual({ hit: 0, hit1: 0, recall: 0, rr: 0, ndcg: 0 });
  });
});

describe("RAG eval summaries", () => {
  const hits = { g01: ["a.md", "z.md"], g02: ["z.md", "b.md"], u01: ["z.md"] };
  const v = variant("b", hits, {
    g01: [run("Yes [1].", hits.g01, ["a.md"]), run("Yes [1].", hits.g01, ["a.md"], { repeat: 2, correctness: 1, faithfulness: 0.5 })],
    g02: [run("The sources do not cover this.", hits.g02, ["b.md", "c.md"], { correctness: 0, faithfulness: null })],
    u01: [run("The documentation does not mention it.", hits.u01, [], { faithfulness: null })],
  });

  it("averages repeats per question before averaging over questions", () => {
    const scores = questionScores(v, questions);
    expect(scores.find((s) => s.id === "g01")).toMatchObject({ correct: 0.75, faithfulness: 0.75, checksPass: 1, varied: true, answerable: true });
    expect(scores.find((s) => s.id === "u01")).toMatchObject({ answerable: false, refused: 1 });
  });

  it("keeps unanswerable questions out of retrieval and correctness, and counts refusals both ways", () => {
    const s = summarizeVariant(v, questions);
    expect(s.answerable).toBe(2);
    expect(s.hitRate.value).toBe(1);
    expect(s.recall.value).toBeCloseTo(0.75);
    expect(s.correctness.value).toBeCloseTo((0.75 + 0) / 2);
    expect(s.declinedUnanswerable).toEqual([1, 1]);
    expect(s.falseRefusals).toEqual([1, 3]);
    expect(s.fullyFaithful).toEqual([1, 2]);
    expect(s.refusalAgreement).toEqual([4, 4]);
    expect(s.varied).toBe(1);
  });

  it("summarises follow-ups by kind", () => {
    const f = summarizeFollowUps([
      { id: "f1", kind: "follow-up", hit: 1, rr: 1 },
      { id: "f2", kind: "follow-up", hit: 0, rr: 0 },
      { id: "f3", kind: "topic-switch", hit: 1, rr: 0.5 },
    ]);
    expect(f.byKind).toEqual({ "follow-up": { hits: 1, total: 2 }, "topic-switch": { hits: 1, total: 1 } });
    expect(f.hitRate.value).toBeCloseTo(2 / 3);
  });

  it("compares variants on the same questions only", () => {
    const a = variant("a", { g01: ["z.md"], g02: ["z.md"], u01: ["z.md"] }, {});
    const recall = compareOn(a, v, "recall", questions)!;
    expect(recall).toMatchObject({ n: 2, better: 2, worse: 0 });
    expect(compareOn(a, v, "correct", questions)).toBeNull();
    expect(compareOn(a, v, "followUpHit", questions)).toMatchObject({ n: 1, better: 1 });
  });
});

describe("RAG eval results from before the upgrade", () => {
  it("moves the single answer into a list and recomputes the checks", () => {
    const legacy = {
      corpus: "c",
      collection: "react_512",
      generator: "local:qwen3:8b",
      judge: "local:qwen3:8b",
      results: [
        {
          variant: "baseline",
          options: { k: 5, mode: "hybrid", rerank: false, context: false, candidates: 20 },
          summary: {},
          rows: [{ id: "g01", hit: 1, recall: 1, rr: 1, retrievalMs: 5, retrieved: ["a.md", "z.md"], answer: "Yes [1] and [2].", faithfulness: 0.5, unsupported: ["x"], citedExpected: 1, invalidCitations: 0 }],
          followUps: { summary: {}, rows: [{ id: "f01", kind: "follow-up", hit: 1, rr: 1 }] },
        },
      ],
    } as unknown as RagReport;
    const r = upgradeReport(legacy, questions, [{ id: "f01", kind: "follow-up", history: ["h"], question: "q", expectedSources: ["a.md"] }]);
    expect(r.version).toBe(2);
    expect(r.repeats).toBe(1);
    expect(r.questions.map((q) => q.id)).toEqual(["g01"]);
    expect(r.followUpQuestions[0]!.history).toEqual(["h"]);
    const row = r.results[0]!.rows[0]!;
    expect(row.answers).toHaveLength(1);
    expect(row.answers![0]).toMatchObject({ cited: ["a.md", "z.md"], faithfulness: 0.5, correctness: null, refused: false });
    expect(row.answers![0]!.checks).toMatchObject({ citesExpected: true, citesOnlyExpected: false, pass: true });
    expect(row).toMatchObject({ ndcg: 1, hit1: 1 });
    expect(upgradeReport(r, [], [])).toBe(r);
  });

  it("keeps questions missing from the dataset answerable", () => {
    const r = upgradeReport({ corpus: "c", collection: "x", generator: "g", judge: "j", results: [{ variant: "v", options: { k: 5, mode: "hybrid" }, rows: [{ id: "old", hit: 1, recall: 1, rr: 1, retrievalMs: 1 }] }] }, [], []);
    expect(questionScores(r.results[0]!, r.questions)[0]!.answerable).toBe(true);
  });
});
