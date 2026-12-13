import { bootstrapInterval, mean, pairedComparison, recallAtK } from "../retrieval/metrics.ts";

/**
 * Deterministic scoring for the hand-written vs LangChain comparison: per-answer code checks,
 * averages over repeated runs per question, intervals over questions and paired comparisons of
 * the two implementations on the same questions.
 */

export interface Question {
  id: string;
  /** Which dataset it came from: "golden" (rag-golden.json) or "retrieval" (retrieval-queries.json). */
  set: string;
  /** paraphrase, identifier, concept or unanswerable (from the dataset); "golden" in files saved before categories. */
  category: string;
  question: string;
  /** Pages that answer it; empty when the documentation does not cover the question. */
  expectedSources: string[];
  /** Key points of a correct answer, shown in the test data. */
  reference?: string;
}

export const isUnanswerable = (q: Pick<Question, "expectedSources">) => q.expectedSources.length === 0;

export interface Row {
  id: string;
  implementation: string;
  trial: number;
  /** An expected page is among the top-K sources; null for a question the documentation does not cover. */
  hit: number | null;
  recall: number | null;
  /** Judge: share of the answer's claims the sources support; null when it makes no claims. */
  faithfulness: number | null;
  /** The answer cites at least one source with [n]. */
  cites: number;
  /** The answer cites an expected page; null for a question the documentation does not cover. */
  citedExpected: number | null;
  /** [n] markers that match no source. */
  invalidCitations: number;
  /** The answer says the sources do not cover the question. */
  abstained: number;
  /** 1 when it abstained exactly when it should: on an unanswerable question, and only there. Absent in older files. */
  abstainOk?: number;
  latencyMs: number;
  llmCalls: number;
  costUSD: number;
  sources?: string[];
  unsupported?: string[];
  answer?: string;
}

export interface Report {
  version: 2;
  date?: string;
  generator: string;
  judge: string;
  tracing: boolean;
  trials: number;
  concurrency?: number;
  k: number;
  implementations: string[];
  questions: Question[];
  rows: Row[];
  hostedSpendUSD?: number;
  /** Set when the file was converted from the first format (one run, golden set, no question text). */
  legacy?: boolean;
}

/** Abstention phrases the RAG prompt asks for when the sources do not cover a question. */
const ABSTAIN = /\b(?:sources?|documentation|docs|context|passages?)\b[^.\n]{0,80}\b(?:do(?:es)?(?: not|n't)|did(?: not|n't))\b[^.\n]{0,40}\b(?:cover|contain|mention|say|include|address|explain|provide|answer)|\bcouldn't produce an answer\b|\bI (?:don't|do not) know\b|\bno (?:information|mention)\b[^.\n]{0,40}\b(?:sources?|documentation)\b/i;
export const isAbstention = (answer: string) => ABSTAIN.test(answer);

/** The code checks on one answer: retrieval of the expected pages and the citations. */
export function checkAnswer(
  q: Pick<Question, "expectedSources">,
  answer: string,
  sources: { n: number; docPath: string }[],
  k: number,
): Pick<Row, "hit" | "recall" | "cites" | "citedExpected" | "invalidCitations" | "abstained" | "abstainOk"> {
  const docs = sources.map((s) => s.docPath);
  const numbers = [...answer.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)].flatMap((m) => m[1]!.split(",").map((n) => Number(n.trim())));
  const byNumber = new Map(sources.map((s) => [s.n, s]));
  const unique = [...new Set(numbers)];
  const cited = unique.flatMap((n) => byNumber.get(n) ?? []);
  const none = isUnanswerable(q);
  const abstained = isAbstention(answer) ? 1 : 0;
  return {
    hit: none ? null : q.expectedSources.some((s) => docs.slice(0, k).includes(s)) ? 1 : 0,
    recall: none ? null : recallAtK(docs, q.expectedSources, k),
    cites: cited.length ? 1 : 0,
    citedExpected: none ? null : cited.some((s) => q.expectedSources.includes(s.docPath)) ? 1 : 0,
    invalidCitations: unique.filter((n) => !byNumber.has(n)).length,
    abstained,
    abstainOk: none === Boolean(abstained) ? 1 : 0,
  };
}

export type Metric = (r: Row) => number | null;

/** Per question: the mean of a metric over the runs that have a value, or null when none has. */
export function perQuestion(rows: Row[], implementation: string, metric: Metric): Map<string, number | null> {
  const values = new Map<string, number[]>();
  for (const r of rows) {
    if (r.implementation !== implementation) continue;
    const v = metric(r);
    const list = values.get(r.id) ?? [];
    if (v !== null && Number.isFinite(v)) list.push(v);
    values.set(r.id, list);
  }
  return new Map([...values].map(([id, xs]) => [id, xs.length ? mean(xs) : null]));
}

/** Mean over questions (each question's runs averaged first) and its 95% bootstrap interval. */
export function summarise(rows: Row[], implementation: string, metric: Metric, ids?: Set<string>) {
  const values = [...perQuestion(rows, implementation, metric)].filter(([id, v]) => v !== null && (!ids || ids.has(id))).map(([, v]) => v!);
  return { mean: mean(values), interval: bootstrapInterval(values), n: values.length };
}

/**
 * Paired comparison of `b` against `a` on the questions both have a value for: questions better,
 * worse and the same in `b`, the mean difference and its 95% bootstrap interval.
 */
export function compareOn(rows: Row[], a: string, b: string, metric: Metric, ids?: Set<string>) {
  const pa = perQuestion(rows, a, metric);
  const pb = perQuestion(rows, b, metric);
  const shared = [...pa.keys()].filter((id) => pa.get(id) !== null && pb.get(id) !== null && pb.get(id) !== undefined && (!ids || ids.has(id)));
  return { n: shared.length, ...pairedComparison(shared.map((id) => pa.get(id)!), shared.map((id) => pb.get(id)!)) };
}

/** Questions where the runs of one implementation disagree on a 0/1 metric. */
export function unstable(rows: Row[], implementation: string, metric: Metric): string[] {
  const seen = new Map<string, Set<number>>();
  for (const r of rows) {
    if (r.implementation !== implementation) continue;
    const v = metric(r);
    if (v === null) continue;
    seen.set(r.id, (seen.get(r.id) ?? new Set()).add(v));
  }
  return [...seen].filter(([, s]) => s.size > 1).map(([id]) => id);
}

interface LegacyReport {
  date?: string;
  generator: string;
  judge: string;
  tracing: boolean;
  results: { implementation: string; rows: (Omit<Row, "implementation" | "trial" | "cites" | "abstained"> & { cites?: number; abstained?: number })[] }[];
}

/**
 * Reads a saved result in either format. The first format (one run over the 20 golden questions,
 * results per implementation, no question text) is converted; question text and expected pages
 * are filled from `known` when the ids match.
 */
export function normalizeReport(raw: Report | LegacyReport, known: Question[] = []): Report {
  if ("version" in raw && raw.version === 2) return raw;
  const legacy = raw as LegacyReport;
  const byId = new Map(known.map((q) => [q.id, q]));
  const ids = [...new Set(legacy.results.flatMap((r) => r.rows.map((x) => x.id)))];
  return {
    version: 2,
    date: legacy.date,
    generator: legacy.generator,
    judge: legacy.judge,
    tracing: legacy.tracing,
    trials: 1,
    k: 5,
    implementations: legacy.results.map((r) => r.implementation),
    questions: ids.map((id) => byId.get(id) ?? { id, set: "golden", category: "golden", question: "", expectedSources: [] }),
    rows: legacy.results.flatMap((r) =>
      r.rows.map((x): Row => ({
        ...x,
        implementation: r.implementation,
        trial: 1,
        cites: x.cites ?? (x.answer && /\[\d+/.test(x.answer) ? 1 : 0),
        abstained: x.abstained ?? (x.answer ? (isAbstention(x.answer) ? 1 : 0) : 0),
        // Every question of the first format was answerable, so abstaining was never right.
        abstainOk: x.answer ? (isAbstention(x.answer) ? 0 : 1) : undefined,
      })),
    ),
    legacy: true,
  };
}

interface GoldenQuestion {
  id: string;
  category?: string;
  question: string;
  expectedSources: string[];
  reference?: string;
}
interface RetrievalQuery {
  id: string;
  query: string;
  kind: string;
  relevant: string[];
}

/**
 * The shared question set: the RAG golden questions, then (optionally) the labelled retrieval
 * queries, skipping any whose wording a golden question already uses (several golden questions
 * were adapted from them).
 */
export function mergeQuestionSets(golden: GoldenQuestion[], retrieval: RetrievalQuery[] = []): Question[] {
  const key = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const out: Question[] = golden.map((q) => ({ id: q.id, set: "golden", category: q.category ?? "golden", question: q.question, expectedSources: q.expectedSources, ...(q.reference && { reference: q.reference }) }));
  const seen = new Set(out.map((q) => key(q.question)));
  for (const q of retrieval) {
    if (seen.has(key(q.query))) continue;
    seen.add(key(q.query));
    out.push({ id: q.id, set: "retrieval", category: q.kind, question: q.query, expectedSources: q.relevant });
  }
  return out;
}
