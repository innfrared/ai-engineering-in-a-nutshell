import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { z } from "zod";
import type { Provider } from "../src/llm/provider.ts";

const DATASETS = new URL("./datasets/", import.meta.url);
const RESULTS = new URL("./results/", import.meta.url);

/** Loads and validates a dataset, so a malformed file fails loudly before any model call. */
export function loadDataset<S extends z.ZodType>(file: string, schema: S): z.infer<S> {
  return schema.parse(JSON.parse(readFileSync(new URL(file, DATASETS), "utf8")));
}

/** Writes a result file under evals/results/ and returns its path. */
export function saveResult(file: string, data: unknown): string {
  const url = new URL(file, RESULTS);
  mkdirSync(dirname(url.pathname), { recursive: true });
  writeFileSync(url, JSON.stringify({ date: new Date().toISOString(), ...(data as object) }, null, 2) + "\n");
  return url.pathname;
}

/** "hosted:gpt-5-mini (reasoning minimal)" */
export const describeProvider = (p: Provider): string =>
  `${p.name}:${p.model}${p.reasoningEffort ? ` (reasoning ${p.reasoningEffort})` : ""}`;

/** Maps with at most `limit` promises in flight; results keep input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
