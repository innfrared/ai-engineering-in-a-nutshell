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

export function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}
