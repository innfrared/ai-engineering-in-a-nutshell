import { bootstrapInterval, mean, pairedComparison } from "../retrieval/metrics.ts";

/**
 * Reliability numbers for the tool-calling eval. pass^k is the chance that k independent runs of
 * a scenario all pass; with n trials of which c passed, the unbiased estimate is C(c,k) / C(n,k)
 * (the tau-bench estimator). pass^1 is the plain pass rate; pass^n is 1 only if every trial passed.
 * Intervals resample scenarios, not trials: trials of one scenario are not independent of each other.
 */

/** Binomial coefficient, exact for the small numbers here. */
export function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

/** Unbiased estimate of pass^k from c passes in n trials (k ≤ n). */
export function passHatK(n: number, c: number, k: number): number {
  if (k > n) throw new Error(`pass^${k} needs at least ${k} trials, got ${n}`);
  return choose(c, k) / choose(n, k);
}

export interface Tally {
  id: string;
  category: string;
  passed: number;
  trials: number;
}

export interface Estimate {
  value: number;
  interval: [number, number];
  scenarios: number;
}

/** Mean pass^k over scenarios with a 95% bootstrap interval over scenarios. */
export function passK(tallies: Tally[], k: number): Estimate {
  const values = tallies.map((t) => passHatK(t.trials, t.passed, Math.min(k, t.trials)));
  return { value: mean(values), interval: bootstrapInterval(values), scenarios: values.length };
}

/** pass^k for every k from 1 to the fewest trials any scenario has: how reliability falls as k grows. */
export function passCurve(tallies: Tally[]): number[] {
  const n = Math.min(...tallies.map((t) => t.trials));
  return Array.from({ length: Number.isFinite(n) ? n : 0 }, (_, i) => passK(tallies, i + 1).value);
}

/** Pass rates of two runs (e.g. local vs hosted) on the scenarios both ran: b minus a. */
export function comparePassRates(a: Tally[], b: Tally[]) {
  const shared = a.filter((t) => b.some((u) => u.id === t.id));
  if (!shared.length) return null;
  const rate = (t: Tally) => t.passed / t.trials;
  const other = new Map(b.map((u) => [u.id, u]));
  return { n: shared.length, ids: shared.map((t) => t.id), ...pairedComparison(shared.map(rate), shared.map((t) => rate(other.get(t.id)!))) };
}
