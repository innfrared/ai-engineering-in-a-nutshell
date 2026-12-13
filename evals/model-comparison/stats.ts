import { bootstrapInterval, mean, pairedComparison } from "../retrieval/metrics.ts";
import { allPass, runChecks, type Check, type CheckResult } from "./checks.ts";
import type { PairVerdict } from "./judge.ts";

/**
 * The saved result format, and the numbers the report derives from it: per prompt and side, the
 * share of runs that pass every code check and the judge's mean grade; then means over prompts with
 * 95% bootstrap intervals, and paired local-vs-hosted comparisons on the same prompts.
 */

export const SIDES = ["local", "hosted"] as const;
export type Side = (typeof SIDES)[number];

export interface Summary {
  ttftMs: number;
  latencyMs: number;
  latencyRangeMs: number[];
  tokensPerSecond: number;
  outputTokens: number;
  costUSD: number;
}

/** One answer from one run. */
export interface Sample {
  text: string;
  ttftMs: number;
  latencyMs: number;
  tokensPerSecond: number;
  outputTokens: number;
  costUSD: number;
  /** "length" when the answer hit the output cap. */
  finishReason?: string | null;
  checks?: CheckResult[];
}

export interface Row {
  id: string;
  category?: string;
  /** Medians over the runs. */
  summary: Record<Side, Summary>;
  /** The first judged run; kept so older readers of the file still work. */
  verdict: PairVerdict | null;
  /** One verdict per judged run (run i's local answer against run i's hosted answer). */
  verdicts?: PairVerdict[];
  /** The first run's answers. */
  answers: Record<Side, string>;
  /** Every run. Absent in results saved before repeats were kept. */
  samples?: Record<Side, Sample[]>;
  prompt?: string;
  reference?: string;
}

export interface Report {
  date?: string;
  runs: number;
  /** Runs that were judged per prompt; older files judged one. */
  judgeRuns?: number;
  models: { local: string; hosted: string; judge: string };
  hostedSpendUSD?: number;
  rows: Row[];
}

export interface DatasetItem {
  id: string;
  category: string;
  prompt: string;
  reference: string;
  checks: Check[];
}

/** A row with everything the report needs filled in, from the dataset when the file predates it. */
export interface Item {
  id: string;
  category: string;
  prompt?: string;
  reference?: string;
  checks: Check[];
  summary: Record<Side, Summary>;
  samples: Record<Side, (Sample & { checks: CheckResult[] })[]>;
  verdicts: PairVerdict[];
}

export function toItems(report: Report, dataset: DatasetItem[]): Item[] {
  const byId = new Map(dataset.map((d) => [d.id, d]));
  return report.rows.map((row) => {
    const d = byId.get(row.id);
    const checks = d?.checks ?? [];
    const samplesOf = (side: Side) =>
      (row.samples?.[side] ?? [{ text: row.answers[side], ...row.summary[side] }]).map((s) => ({ ...s, checks: s.checks ?? runChecks(checks, s.text) }));
    return {
      id: row.id,
      category: row.category ?? d?.category ?? "other",
      prompt: row.prompt ?? d?.prompt,
      reference: row.reference ?? d?.reference,
      checks,
      summary: row.summary,
      samples: { local: samplesOf("local"), hosted: samplesOf("hosted") },
      verdicts: row.verdicts ?? (row.verdict ? [row.verdict] : []),
    };
  });
}

/** Share of this side's runs that passed every code check; null when the prompt has none. */
export function checkRate(item: Item, side: Side): number | null {
  const passes = item.samples[side].map((s) => allPass(s.checks)).filter((p): p is boolean => p !== null);
  return passes.length ? mean(passes.map(Number)) : null;
}

/** The judge's mean grade for this side, 0–1; null when no verdict has grades. */
export function judgeScore(item: Item, side: Side): number | null {
  const grades = item.verdicts.flatMap((v) => (v.grades ? [v.grades[side] / 2] : []));
  return grades.length ? mean(grades) : null;
}

export type Metric = (item: Item, side: Side) => number | null;

export interface SideStat {
  mean: number;
  interval: [number, number];
  n: number;
}

/** Mean of a metric over the prompts that have it, with a 95% bootstrap interval over prompts. */
export function sideStat(items: Item[], side: Side, metric: Metric): SideStat | null {
  const values = items.map((i) => metric(i, side)).filter((v): v is number => v !== null);
  return values.length ? { mean: mean(values), interval: bootstrapInterval(values), n: values.length } : null;
}

/** Hosted minus local on the same prompts: how many prompts each side did better on, and whether the gap is clear. */
export function paired(items: Item[], metric: Metric) {
  const both = items.filter((i) => metric(i, "local") !== null && metric(i, "hosted") !== null);
  if (!both.length) return null;
  return { n: both.length, ...pairedComparison(both.map((i) => metric(i, "local")!), both.map((i) => metric(i, "hosted")!)) };
}

/** Pairwise verdicts over every judged run: wins per side, ties, and how many orders disagreed. */
export function tally(items: Item[]) {
  const verdicts = items.flatMap((i) => i.verdicts);
  return {
    local: verdicts.filter((v) => v.winner === "local").length,
    hosted: verdicts.filter((v) => v.winner === "hosted").length,
    tie: verdicts.filter((v) => v.winner === "tie").length,
    inconsistent: verdicts.filter((v) => !v.consistent).length,
    total: verdicts.length,
  };
}

/** Prompts whose answers did not pass the same checks in every run (the model is not stable there). */
export const flaky = (items: Item[], side: Side) => items.filter((i) => {
  const r = checkRate(i, side);
  return r !== null && r > 0 && r < 1;
});

/**
 * Where the judge and the code checks disagree on the same answer (judged runs only): the judge
 * called it correct although a check failed, or wrong although every check passed.
 */
export function judgeVsChecks(items: Item[]) {
  const lenient: string[] = [];
  const harsh: string[] = [];
  let both = 0;
  for (const item of items) {
    item.verdicts.forEach((v, run) => {
      if (!v.grades) return;
      for (const side of SIDES) {
        const pass = allPass(item.samples[side][run]?.checks ?? []);
        if (pass === null) continue;
        both++;
        if (!pass && v.grades[side] === 2) lenient.push(`${item.id}/${side}`);
        if (pass && v.grades[side] === 0) harsh.push(`${item.id}/${side}`);
      }
    });
  }
  return { both, lenient, harsh };
}

export const categories = (items: Item[]) => [...new Set(items.map((i) => i.category))];
