/**
 * Document-level metrics over a ranked list of chunk hits. Relevance is labelled per document, so
 * the same labels work for every chunk size.
 */

/** Share of relevant documents that appear among the top `k` hits. */
export function recallAtK(rankedDocs: string[], relevant: string[], k: number): number {
  const top = new Set(rankedDocs.slice(0, k));
  return relevant.filter((d) => top.has(d)).length / relevant.length;
}

/** 1 / rank of the first relevant hit (0 if none). */
export function reciprocalRank(rankedDocs: string[], relevant: string[]): number {
  const i = rankedDocs.findIndex((d) => relevant.includes(d));
  return i < 0 ? 0 : 1 / (i + 1);
}

/**
 * nDCG@k with binary relevance: each relevant document earns 1 / log2(rank + 1) at the first
 * position it appears; repeats of a document already seen earn nothing, so ten chunks of one page
 * count once. Normalised by the best possible list, all relevant documents first.
 */
export function ndcgAtK(rankedDocs: string[], relevant: string[], k: number): number {
  const seen = new Set<string>();
  let dcg = 0;
  rankedDocs.slice(0, k).forEach((d, i) => {
    if (relevant.includes(d) && !seen.has(d)) dcg += 1 / Math.log2(i + 2);
    seen.add(d);
  });
  let ideal = 0;
  for (let i = 0; i < Math.min(relevant.length, k); i++) ideal += 1 / Math.log2(i + 2);
  return ideal ? dcg / ideal : 0;
}

/** Number of different documents among the top `k` hits. */
export const distinctDocs = (rankedDocs: string[], k: number) => new Set(rankedDocs.slice(0, k)).size;

export function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

export const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** A small seeded generator, so bootstrap intervals are the same on every run and --report. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/**
 * 95% bootstrap interval of the mean over queries: resample the queries with replacement many
 * times and take the 2.5th and 97.5th percentile of the resampled means.
 */
export function bootstrapInterval(values: number[], samples = 2000, seed = 7): [number, number] {
  if (!values.length) return [0, 0];
  const next = random(seed);
  const means: number[] = [];
  for (let s = 0; s < samples; s++) {
    let total = 0;
    for (let i = 0; i < values.length; i++) total += values[Math.floor(next() * values.length)]!;
    means.push(total / values.length);
  }
  return [percentile(means, 2.5), percentile(means, 97.5)];
}

/**
 * Paired comparison of two setups on the same queries: how many queries got better, worse or
 * stayed the same, the mean difference, and its 95% bootstrap interval. The difference is
 * "clear" when the interval does not include 0.
 */
export function pairedComparison(a: number[], b: number[]) {
  const diffs = b.map((x, i) => x - a[i]!);
  const [low, high] = bootstrapInterval(diffs);
  return {
    better: diffs.filter((d) => d > 1e-9).length,
    worse: diffs.filter((d) => d < -1e-9).length,
    same: diffs.filter((d) => Math.abs(d) <= 1e-9).length,
    meanDiff: mean(diffs),
    interval: [low, high] as [number, number],
    clear: low > 0 || high < 0,
  };
}
