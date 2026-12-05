/**
 * pgvector vs Qdrant on the same chunks and embeddings: query latency (with and without a
 * metadata filter), throughput under concurrency, HNSW recall against an exact scan, and the
 * ingestion and storage figures recorded by eval:prepare.
 *
 *   npm run eval:prepare && npm run eval:backends
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { createEmbedder } from "../../src/embeddings/embedder.ts";
import { PgVectorStore } from "../../src/retrieval/pg-store.ts";
import { QdrantStore } from "../../src/retrieval/qdrant-store.ts";
import type { VectorStore } from "../../src/retrieval/store.ts";
import { SEARCH_MODES, type SearchQuery } from "../../src/retrieval/types.ts";
import { loadDataset, mapLimit, saveResult } from "../shared.ts";
import { CHUNKINGS } from "./chunkings.ts";
import { percentile } from "./metrics.ts";

const { values: args } = parseArgs({ options: { reps: { type: "string", default: "20" }, concurrency: { type: "string", default: "8" } } });
const REPS = Number(args.reps);
const CONCURRENCY = Number(args.concurrency);

const { queries } = loadDataset("retrieval-queries.json", z.object({ queries: z.array(z.object({ id: z.string(), query: z.string() })) }));
const embedder = createEmbedder();
const { vectors } = await embedder.embed(queries.map((q) => q.query), "eval.backends/queries");
const stores: VectorStore[] = [new PgVectorStore(env.DATABASE_URL), new QdrantStore(env.QDRANT_URL)];
// Query embeddings are computed once above, so timings below are database time only.
const queryAt = (i: number, over: Partial<SearchQuery>): SearchQuery => ({ vector: vectors[i % queries.length]!, text: queries[i % queries.length]!.query, k: 5, mode: "vector", ...over });

async function latency(store: VectorStore, collection: string, over: Partial<SearchQuery>) {
  for (let i = 0; i < queries.length; i++) await store.search(collection, queryAt(i, over)); // warm-up
  const ms: number[] = [];
  for (let i = 0; i < REPS * queries.length; i++) {
    const t = performance.now();
    await store.search(collection, queryAt(i, over));
    ms.push(performance.now() - t);
  }
  return { p50: +percentile(ms, 50).toFixed(2), p95: +percentile(ms, 95).toFixed(2), p99: +percentile(ms, 99).toFixed(2) };
}

async function throughput(store: VectorStore, collection: string, over: Partial<SearchQuery>) {
  const n = REPS * queries.length;
  const t = performance.now();
  await mapLimit(Array.from({ length: n }, (_, i) => i), CONCURRENCY, (i) => store.search(collection, queryAt(i, over)));
  return Math.round(n / ((performance.now() - t) / 1000));
}

/** Share of the exact top-10 that the HNSW search also returns. */
async function annRecall(store: VectorStore, collection: string) {
  let overlap = 0;
  for (let i = 0; i < queries.length; i++) {
    const approx = new Set((await store.search(collection, queryAt(i, { k: 10 }))).map((h) => h.id));
    const exact = await store.search(collection, queryAt(i, { k: 10, exact: true }));
    overlap += exact.filter((h) => approx.has(h.id)).length / exact.length;
  }
  return +(overlap / queries.length).toFixed(3);
}

const rows = [];
for (const { collection } of CHUNKINGS) {
  for (const store of stores) {
    const row: Record<string, unknown> = { collection, backend: store.backend, annRecallAt10: await annRecall(store, collection) };
    for (const mode of SEARCH_MODES) {
      row[mode] = await latency(store, collection, { mode });
      row[`${mode}Filtered`] = await latency(store, collection, { mode, filter: { section: "workloads" } });
      row[`${mode}Qps`] = await throughput(store, collection, { mode });
    }
    rows.push(row);
    const v = row.vector as { p50: number; p95: number };
    const h = row.hybrid as { p50: number; p95: number };
    const vf = row.vectorFiltered as { p50: number };
    console.log(
      `${collection.padEnd(9)} ${store.backend.padEnd(8)} vector p50 ${v.p50}ms p95 ${v.p95}ms · filtered p50 ${vf.p50}ms · hybrid p50 ${h.p50}ms p95 ${h.p95}ms · ` +
        `QPS@${CONCURRENCY} vector ${row.vectorQps} hybrid ${row.hybridQps} · HNSW recall@10 ${row.annRecallAt10}`,
    );
  }
}
await Promise.all(stores.map((s) => s.close()));

const ingest = JSON.parse(readFileSync(new URL("../results/retrieval/ingest.json", import.meta.url), "utf8"));
console.log(`\n→ ${saveResult("retrieval/backends.json", { reps: REPS, concurrency: CONCURRENCY, rows, ingest: ingest.reports })}`);
