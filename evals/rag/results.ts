import { median } from "../shared.ts";
import { bootstrapInterval, mean, ndcgAtK, pairedComparison, recallAtK, reciprocalRank } from "../retrieval/metrics.ts";
import { checkAnswer, type AnswerChecks } from "./checks.ts";

/**
 * The saved shape of a RAG eval run, and the numbers computed from it. Everything the report
 * prints is derived here from per-question rows, so --report gives the same numbers as the live
 * run, and result files from before the upgrade (one answer per question, no question text) are
 * brought into the same shape by upgradeReport.
 */

export interface GoldenQuestion {
  id: string;
  question: string;
  category: string;
  /** Empty for a question the documentation does not cover. */
  expectedSources: string[];
  /** Key points of a correct answer, for the correctness judge. */
  reference?: string;
}

export interface FollowUpQuestion {
  id: string;
  kind: string;
  history: string[];
  question: string;
  expectedSources: string[];
}

export interface AnswerRun {
  repeat: number;
  answer: string;
  /** Pages cited, in order of first citation. */
  cited: string[];
  invalidCitations: number;
  refused: boolean;
  checks: AnswerChecks;
  faithfulness: number | null;
  unsupported: string[];
  /** Judge's grade 0–2 against the reference; null when not judged (older results). */
  correctness: number | null;
  correctnessReason?: string;
  /** The judge's view of whether the answer declined; compared with `refused`. */
  judgeDeclined?: boolean | null;
  answerCostUSD?: number;
  answerTokensIn?: number;
  answerTokensOut?: number;
  answerMs?: number;
  judgeCostUSD?: number;
  /** Another variant retrieved the same chunks for this question, so its answer was reused. */
  reusedFrom?: string;
  /** The answer failed; the scores are null and the checks do not count. */
  error?: string;
  /** A judge call failed after the answer was given; that judge's score is null. */
  judgeError?: string;
}

export interface RagRow {
  id: string;
  hit: number;
  recall: number;
  rr: number;
  ndcg?: number;
  hit1?: number;
  retrievalMs: number;
  queries?: string[];
  retrieved?: string[];
  answers?: AnswerRun[];
}

export interface FollowUpRow {
  id: string;
  kind: string;
  hit: number;
  recall?: number;
  rr: number;
  queries?: string[];
  retrieved?: string[];
}

export interface RetrievalSettings {
  k: number;
  mode: string;
  rerank?: boolean;
  context?: boolean;
  candidates?: number;
  rewrite?: boolean;
}

export interface VariantResult {
  variant: string;
  options: RetrievalSettings;
  summary?: unknown;
  rows: RagRow[];
  followUps?: { summary?: unknown; rows: FollowUpRow[] };
}

export interface RagReport {
  version?: number;
  date?: string;
  corpus: string;
  collection: string;
  backend?: string;
  generator: string;
  judge: string;
  repeats?: number;
  questions?: GoldenQuestion[];
  followUpQuestions?: FollowUpQuestion[];
  hostedSpendUSD?: number;
  results: VariantResult[];
}

/** A report in the current shape: question text and labels present, answers as lists. */
export type FullReport = RagReport & { version: 2; repeats: number; questions: GoldenQuestion[]; followUpQuestions: FollowUpQuestion[] };

export const RESULT_VERSION = 2 as const;

/** Questions from older datasets have no category; they were all answerable. */
export const isAnswerable = (q: Pick<GoldenQuestion, "category"> | undefined) => q?.category !== "unanswerable";

/** Retrieval metrics for one ranked list of pages against the expected ones (none for an unanswerable question). */
export function retrievalScores(docs: string[], expected: string[], k: number) {
  if (!expected.length) return { hit: 0, hit1: 0, recall: 0, rr: 0, ndcg: 0 };
  return {
    hit: expected.some((s) => docs.slice(0, k).includes(s)) ? 1 : 0,
    hit1: expected.includes(docs[0] ?? "") ? 1 : 0,
    recall: recallAtK(docs, expected, k),
    rr: reciprocalRank(docs, expected),
    ndcg: ndcgAtK(docs, expected, k),
  };
}

type LegacyRow = RagRow & {
  answer?: string;
  faithfulness?: number | null;
  unsupported?: string[];
  invalidCitations?: number;
  answerCostUSD?: number;
  answerTokensIn?: number;
  answerTokensOut?: number;
  answerMs?: number;
  judgeCostUSD?: number;
};

/**
 * Brings a saved result into the current shape. Files written before the upgrade kept one answer
 * per question at the top level of the row and no question text; the questions are looked up in
 * the current datasets by id (the 20 original golden questions and 9 follow-ups are unchanged),
 * and the deterministic checks are recomputed from the answer and the retrieved pages.
 */
export function upgradeReport(raw: RagReport, golden: GoldenQuestion[], followUps: FollowUpQuestion[]): FullReport {
  if (raw.version === RESULT_VERSION && raw.questions && raw.followUpQuestions) return raw as FullReport;
  const ids = new Set(raw.results.flatMap((r) => r.rows.map((x) => x.id)));
  const followIds = new Set(raw.results.flatMap((r) => r.followUps?.rows.map((x) => x.id) ?? []));
  const questions = raw.questions ?? [...ids].map((id) => golden.find((q) => q.id === id) ?? { id, question: "(not in the current dataset)", category: "unknown", expectedSources: [] });
  const followUpQuestions =
    raw.followUpQuestions ?? [...followIds].map((id) => followUps.find((q) => q.id === id) ?? { id, kind: "unknown", history: [], question: "(not in the current dataset)", expectedSources: [] });
  const expectedOf = (id: string) => questions.find((q) => q.id === id)?.expectedSources ?? [];
  const results = raw.results.map((v) => ({
    ...v,
    rows: v.rows.map((row) => {
      const legacy = row as LegacyRow;
      const retrieved = row.retrieved ?? [];
      const extra = row.retrieved ? { ndcg: row.ndcg ?? ndcgAtK(retrieved, expectedOf(row.id), v.options.k), hit1: row.hit1 ?? (expectedOf(row.id).includes(retrieved[0] ?? "") ? 1 : 0) } : {};
      if (row.answers || legacy.answer === undefined) return { ...row, ...extra };
      const c = checkAnswer(legacy.answer, retrieved, expectedOf(row.id));
      const { cited, invalid, refused, ...checks } = c;
      const run: AnswerRun = {
        repeat: 1,
        answer: legacy.answer,
        cited,
        // Older rows counted invalid citations from the live sources; keep that count.
        invalidCitations: legacy.invalidCitations ?? invalid.length,
        refused,
        checks: { ...checks, validCitations: (legacy.invalidCitations ?? invalid.length) === 0 },
        faithfulness: legacy.faithfulness ?? null,
        unsupported: legacy.unsupported ?? [],
        correctness: null,
        judgeDeclined: null,
        answerCostUSD: legacy.answerCostUSD,
        answerTokensIn: legacy.answerTokensIn,
        answerTokensOut: legacy.answerTokensOut,
        answerMs: legacy.answerMs,
        judgeCostUSD: legacy.judgeCostUSD,
      };
      return { id: row.id, hit: row.hit, recall: row.recall, rr: row.rr, retrievalMs: row.retrievalMs, queries: row.queries, retrieved: row.retrieved, ...extra, answers: [run] };
    }),
  }));
  return { ...raw, version: 2, repeats: raw.repeats ?? 1, questions, followUpQuestions, results };
}

// ── per question ────────────────────────────────────────────────────────────────────────────────

export interface QuestionScores {
  id: string;
  category: string;
  answerable: boolean;
  hit: number;
  recall: number;
  rr: number;
  ndcg: number;
  /** Mean judge grade over the repeats, scaled to 0–1; null when no answer was judged. */
  correct: number | null;
  faithfulness: number | null;
  /** Share of repeats whose deterministic checks all passed. */
  checksPass: number | null;
  refused: number | null;
  /** The judge's grade differed between repeats. */
  varied: boolean;
}

const avg = (xs: (number | null | undefined)[]) => {
  const v = xs.filter((x): x is number => typeof x === "number");
  return v.length ? mean(v) : null;
};

export function questionScores(v: VariantResult, questions: GoldenQuestion[]): QuestionScores[] {
  return v.rows.map((row) => {
    const q = questions.find((x) => x.id === row.id);
    const answers = (row.answers ?? []).filter((a) => !a.error);
    const grades = answers.map((a) => a.correctness).filter((x): x is number => x !== null);
    return {
      id: row.id,
      category: q?.category ?? "unknown",
      answerable: isAnswerable(q),
      hit: row.hit,
      recall: row.recall,
      rr: row.rr,
      ndcg: row.ndcg ?? 0,
      correct: grades.length ? mean(grades) / 2 : null,
      faithfulness: avg(answers.map((a) => a.faithfulness)),
      checksPass: answers.length ? mean(answers.map((a) => (a.checks.pass ? 1 : 0))) : null,
      refused: answers.length ? mean(answers.map((a) => (a.refused ? 1 : 0))) : null,
      varied: new Set(grades).size > 1,
    };
  });
}

// ── per variant ─────────────────────────────────────────────────────────────────────────────────

export interface Interval {
  value: number | null;
  interval: [number, number] | null;
}
const withInterval = (xs: (number | null)[]): Interval => {
  const v = xs.filter((x): x is number => x !== null);
  return v.length ? { value: mean(v), interval: bootstrapInterval(v) } : { value: null, interval: null };
};

export interface VariantSummary {
  answerable: number;
  unanswerable: number;
  hitRate: Interval;
  hit1: number | null;
  recall: Interval;
  mrr: Interval;
  ndcg: number | null;
  medianRetrievalMs: number;
  answers: number;
  /** Judge grade over the answerable questions (unanswerable ones are scored by declinedUnanswerable). */
  correctness: Interval;
  faithfulness: Interval;
  /** Answers whose every claim was supported, out of answers that made claims. */
  fullyFaithful: [number, number];
  checksPass: Interval;
  invalidCitations: number;
  /** Answers with at least one citation, out of answers that did not decline. */
  cited: [number, number];
  citesExpected: [number, number];
  citesOnlyExpected: [number, number];
  /** Declined, out of answers to unanswerable questions. */
  declinedUnanswerable: [number, number];
  /** Declined, out of answers to answerable questions. */
  falseRefusals: [number, number];
  /** Code's refusal check and the judge agreed, out of answers the judge saw. */
  refusalAgreement: [number, number];
  /** Questions whose grade changed between repeats. */
  varied: number;
  errors: number;
  medianAnswerMs: number | null;
  answerCostUSD: number;
  judgeCostUSD: number;
  answerTokensIn: number;
  answerTokensOut: number;
}

const count = <T>(xs: T[], test: (x: T) => boolean | null | undefined): [number, number] => {
  const applicable = xs.filter((x) => test(x) !== null && test(x) !== undefined);
  return [applicable.filter((x) => test(x) === true).length, applicable.length];
};

export function summarizeVariant(v: VariantResult, questions: GoldenQuestion[]): VariantSummary {
  const scores = questionScores(v, questions);
  const answerable = scores.filter((s) => s.answerable);
  const answerableById = new Map(scores.map((s) => [s.id, s.answerable]));
  const answers = v.rows.flatMap((r) => (r.answers ?? []).map((a) => ({ ...a, answerable: answerableById.get(r.id) ?? true })));
  const ok = answers.filter((a) => !a.error);
  const judged = ok.filter((a) => a.judgeDeclined !== null && a.judgeDeclined !== undefined);
  const faithful = ok.filter((a) => a.faithfulness !== null);
  const sumOf = (get: (a: AnswerRun) => number | undefined) => answers.reduce((n, a) => n + (get(a) ?? 0), 0);
  const ms = ok.map((a) => a.answerMs).filter((x): x is number => typeof x === "number");
  return {
    answerable: answerable.length,
    unanswerable: scores.length - answerable.length,
    hitRate: withInterval(answerable.map((s) => s.hit)),
    hit1: avg(v.rows.filter((r) => answerableById.get(r.id)).map((r) => r.hit1)),
    recall: withInterval(answerable.map((s) => s.recall)),
    mrr: withInterval(answerable.map((s) => s.rr)),
    ndcg: avg(answerable.map((s) => s.ndcg)),
    medianRetrievalMs: Math.round(median(v.rows.map((r) => r.retrievalMs))),
    answers: answers.length,
    correctness: withInterval(answerable.map((s) => s.correct)),
    faithfulness: withInterval(scores.map((s) => s.faithfulness)),
    fullyFaithful: [faithful.filter((a) => a.faithfulness === 1).length, faithful.length],
    checksPass: withInterval(scores.map((s) => s.checksPass)),
    invalidCitations: sumOf((a) => a.invalidCitations),
    cited: count(ok, (a) => a.checks.hasCitation),
    citesExpected: count(ok, (a) => a.checks.citesExpected),
    citesOnlyExpected: count(ok, (a) => a.checks.citesOnlyExpected),
    declinedUnanswerable: count(ok, (a) => (a.answerable ? null : a.refused)),
    falseRefusals: count(ok, (a) => (a.answerable ? a.refused : null)),
    refusalAgreement: [judged.filter((a) => a.judgeDeclined === a.refused).length, judged.length],
    varied: scores.filter((s) => s.varied).length,
    errors: answers.length - ok.length,
    medianAnswerMs: ms.length ? Math.round(median(ms)) : null,
    answerCostUSD: sumOf((a) => (a.reusedFrom ? 0 : a.answerCostUSD)),
    judgeCostUSD: sumOf((a) => (a.reusedFrom ? 0 : a.judgeCostUSD)),
    answerTokensIn: sumOf((a) => (a.reusedFrom ? 0 : a.answerTokensIn)),
    answerTokensOut: sumOf((a) => (a.reusedFrom ? 0 : a.answerTokensOut)),
  };
}

export interface FollowUpSummary {
  conversations: number;
  hitRate: Interval;
  mrr: number | null;
  byKind: Record<string, { hits: number; total: number }>;
}

export function summarizeFollowUps(rows: FollowUpRow[]): FollowUpSummary {
  const byKind: FollowUpSummary["byKind"] = {};
  for (const r of rows) {
    const k = (byKind[r.kind] ??= { hits: 0, total: 0 });
    k.total++;
    k.hits += r.hit;
  }
  return { conversations: rows.length, hitRate: withInterval(rows.map((r) => r.hit)), mrr: avg(rows.map((r) => r.rr)), byKind };
}

// ── paired comparisons ──────────────────────────────────────────────────────────────────────────

export type PairedMetric = "recall" | "rr" | "hit" | "correct" | "faithfulness" | "checksPass" | "followUpHit" | "followUpRR";

/**
 * Per-question values of a metric for two variants, aligned by question and kept only where both
 * have a value, then compared: better/worse/same counts, mean difference and its bootstrap interval.
 */
export function compareOn(a: VariantResult, b: VariantResult, metric: PairedMetric, questions: GoldenQuestion[]) {
  let pairs: [number, number][];
  if (metric === "followUpHit" || metric === "followUpRR") {
    const key = metric === "followUpHit" ? "hit" : "rr";
    const bRows = new Map((b.followUps?.rows ?? []).map((r) => [r.id, r]));
    pairs = (a.followUps?.rows ?? []).flatMap((r): [number, number][] => (bRows.has(r.id) ? [[r[key], bRows.get(r.id)![key]]] : []));
  } else {
    const sa = questionScores(a, questions);
    const sb = new Map(questionScores(b, questions).map((s) => [s.id, s]));
    const retrieval = metric === "recall" || metric === "rr" || metric === "hit";
    pairs = sa.flatMap((s): [number, number][] => {
      const t = sb.get(s.id);
      if (!t || (retrieval && !s.answerable)) return [];
      const x = s[metric];
      const y = t[metric];
      return x === null || y === null ? [] : [[x, y]];
    });
  }
  if (!pairs.length) return null;
  return { n: pairs.length, ...pairedComparison(pairs.map((p) => p[0]), pairs.map((p) => p[1])) };
}
