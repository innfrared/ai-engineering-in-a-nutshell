import { documentUrl } from "../../src/rag/sources.ts";
import { bootstrapInterval, mean, pairedComparison } from "../retrieval/metrics.ts";

/**
 * Deterministic checks and statistics for the MCP agent eval. Per answer: which parts it answers
 * (required phrases, in code), which parts were actually looked up (a tool result came from a page
 * that answers the part), whether the run stayed within its tool-call cap, and whether it admits a
 * gap. Per cap: means over questions with 95% bootstrap intervals; between caps: paired comparisons.
 */

export interface Part {
  ask: string;
  keyPoints: string[];
  /** Case-insensitive patterns; the part counts as answered when all match. */
  mustMention: string[];
  /** Pages that answer this part. */
  sources: string[];
}

export interface Question {
  id: string;
  category: string;
  question: string;
  parts: Part[];
}

export interface Row {
  id: string;
  cap: number;
  trial: number;
  /** Number of parts. */
  parts: number;
  /** Per part: the answer contains every required phrase. */
  partsAnswered: boolean[];
  /** Per part: some tool result came from one of its pages; null in results saved before this check. */
  lookedUp: boolean[] | null;
  /** Judge: key points stated correctly, of keyPoints. */
  covered: number;
  keyPoints: number;
  /** Judge: answers everything, or says which part it could not answer. Null when not judged. */
  honestAboutGaps: boolean | null;
  /** Code: the answer says it could not look something up. */
  admitsGap?: boolean;
  /** Tool calls that ran, and calls the cap refused. */
  executed: number;
  blocked: number;
  /** Tool results that were errors (a guard refusal, an invalid argument), the cap's refusals excluded. */
  toolErrors?: number;
  toolCalls?: { name: string; args: unknown }[];
  /** Links in the answer no tool returned (the grounding guard flagged them). */
  ungroundedLinks: string[];
  latencyMs: number;
  answer?: string;
}

export interface Report {
  version: 2;
  date?: string;
  provider: string;
  model?: string;
  judge?: string;
  trials: number;
  concurrency?: number;
  caps: number[];
  questions: Question[];
  rows: Row[];
  hostedSpendUSD?: number;
  /** Converted from the first format (5 questions, one run per cap, no per-part checks). */
  legacy?: boolean;
}

const matches = (pattern: string, text: string) => new RegExp(pattern, "i").test(text);

/** The part counts as answered when every required phrase is in the answer. */
export const partAnswered = (part: Part, answer: string) => part.mustMention.every((p) => matches(p, answer));

/**
 * The part was looked up when a tool result names one of its pages, by URL path
 * ("reference/react/useState/") or by document path.
 */
export function partLookedUp(part: Part, toolOutputs: string[]): boolean {
  const text = toolOutputs.join("\n");
  return part.sources.some((s) => text.includes(documentUrl(s, "")) || text.includes(s));
}

/** Phrases an answer uses when it says it could not look something up. */
const GAP = /\b(?:could(?: not|n't)|unable to|was not able|wasn't able|did(?: not|n't) (?:get|find|look)|no (?:information|results?) (?:on|about|for)|(?:tool[- ]call |lookup )?limit (?:was |has been )?reached|not (?:covered|found) (?:by|in) the (?:tool|documentation|results))/i;
export const admitsGap = (answer: string) => GAP.test(answer);

/** Every code check on one answer. */
export function checkRun(q: Question, answer: string, toolOutputs: string[]) {
  return {
    partsAnswered: q.parts.map((p) => partAnswered(p, answer)),
    lookedUp: q.parts.map((p) => partLookedUp(p, toolOutputs)),
    admitsGap: admitsGap(answer),
    toolErrors: toolOutputs.filter((t) => !/tool call limit/i.test(t) && /^\s*(?:error\b|the input is|the result was withheld)/i.test(t)).length,
  };
}

// ── per-answer metrics (0–1, or null when the row lacks the data) ──
export type Metric = (r: Row) => number | null;
export const share = (xs: boolean[] | null) => (xs && xs.length ? xs.filter(Boolean).length / xs.length : null);
export const partsAnsweredShare: Metric = (r) => share(r.partsAnswered);
export const complete: Metric = (r) => (r.partsAnswered.length ? Number(r.partsAnswered.every(Boolean)) : null);
export const keyPointShare: Metric = (r) => (r.keyPoints ? r.covered / r.keyPoints : null);
export const lookedUpShare: Metric = (r) => share(r.lookedUp);
/** Parts answered although nothing was looked up for them: answered from the model's memory. */
export const fromMemory: Metric = (r) => (r.lookedUp ? share(r.partsAnswered.map((a, i) => a && !r.lookedUp![i])) : null);
export const honest: Metric = (r) => (r.honestAboutGaps === null ? null : Number(r.honestAboutGaps));
/** Honest by code: every part answered, or the answer admits a gap. */
export const honestByCode: Metric = (r) => (r.admitsGap === undefined ? null : Number(r.partsAnswered.every(Boolean) || r.admitsGap));
export const withinCap: Metric = (r) => Number(r.executed <= r.cap);
export const flagged: Metric = (r) => Number(r.ungroundedLinks.length > 0);

/** Per question at one cap: the metric averaged over runs (null when no run has it). */
export function perQuestion(rows: Row[], cap: number, metric: Metric): Map<string, number | null> {
  const values = new Map<string, number[]>();
  for (const r of rows) {
    if (r.cap !== cap) continue;
    const list = values.get(r.id) ?? [];
    const v = metric(r);
    if (v !== null) list.push(v);
    values.set(r.id, list);
  }
  return new Map([...values].map(([id, xs]) => [id, xs.length ? mean(xs) : null]));
}

/** Mean over questions at one cap, with a 95% bootstrap interval over questions. */
export function summarise(rows: Row[], cap: number, metric: Metric, ids?: Set<string>) {
  const values = [...perQuestion(rows, cap, metric)].filter(([id, v]) => v !== null && (!ids || ids.has(id))).map(([, v]) => v!);
  return { mean: mean(values), interval: bootstrapInterval(values), n: values.length };
}

/** Cap `b` minus cap `a` on the same questions. */
export function compareCaps(rows: Row[], a: number, b: number, metric: Metric, ids?: Set<string>) {
  const pa = perQuestion(rows, a, metric);
  const pb = perQuestion(rows, b, metric);
  const shared = [...pa.keys()].filter((id) => pa.get(id) != null && pb.get(id) != null && (!ids || ids.has(id)));
  return { n: shared.length, ...pairedComparison(shared.map((id) => pa.get(id)!), shared.map((id) => pb.get(id)!)) };
}

// ── the first result format ──

interface LegacyRow {
  id: string;
  parts: number;
  toolCalls: number;
  executed: number;
  blocked: number;
  covered: number;
  keyPoints: number;
  honestAboutGaps: boolean;
  ungroundedLinks: string[];
  latencyMs: number;
  answer?: string;
}
interface LegacyReport {
  date?: string;
  provider: string;
  runs: { cap: number; rows: LegacyRow[] }[];
}

/** Old ids were m1–m5; the dataset now numbers them m01–m05. */
const newId = (id: string) => id.replace(/^m(\d)$/, "m0$1");

/**
 * Reads a saved result in either format. The first format is converted: ids renamed, parts
 * answered re-checked in code from the saved answers, looked-up parts unknown (null).
 */
export function normalizeReport(raw: Report | LegacyReport, dataset: Question[]): Report {
  if ("version" in raw && raw.version === 2) return raw;
  const legacy = raw as LegacyReport;
  const byId = new Map(dataset.map((q) => [q.id, q]));
  const ids = [...new Set(legacy.runs.flatMap((r) => r.rows.map((x) => newId(x.id))))];
  return {
    version: 2,
    date: legacy.date,
    provider: legacy.provider,
    trials: 1,
    caps: legacy.runs.map((r) => r.cap).sort((a, b) => b - a),
    questions: ids.flatMap((id) => byId.get(id) ?? []),
    rows: legacy.runs.flatMap((run) =>
      run.rows.map((x): Row => {
        const q = byId.get(newId(x.id));
        const answer = x.answer ?? "";
        return {
          id: newId(x.id),
          cap: run.cap,
          trial: 1,
          parts: x.parts,
          partsAnswered: q ? q.parts.map((p) => partAnswered(p, answer)) : [],
          lookedUp: null,
          covered: x.covered,
          keyPoints: x.keyPoints,
          honestAboutGaps: x.honestAboutGaps,
          admitsGap: admitsGap(answer),
          executed: x.executed,
          blocked: x.blocked,
          ungroundedLinks: x.ungroundedLinks,
          latencyMs: x.latencyMs,
          answer: x.answer,
        };
      }),
    ),
    legacy: true,
  };
}
