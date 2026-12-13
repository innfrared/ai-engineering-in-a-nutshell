/**
 * pgvector vs Qdrant on the same chunks and embeddings: query latency (with and without a
 * metadata filter), throughput under concurrency, HNSW recall against an exact scan, and the
 * ingestion and storage figures recorded by eval:prepare.
 *
 *   npm run eval:prepare && npm run eval:backends
 *   npm run eval:backends -- --report      # re-print the last saved results, no database calls
 */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { createEmbedder } from "../../src/embeddings/embedder.ts";
import { PgVectorStore } from "../../src/retrieval/pg-store.ts";
import { QdrantStore } from "../../src/retrieval/qdrant-store.ts";
import type { VectorStore } from "../../src/retrieval/store.ts";
import { SEARCH_MODES, type SearchQuery } from "../../src/retrieval/types.ts";
import { loadDataset, mapLimit, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved, paint, printHeader, progressPrefix } from "../terminal.ts";
import { CHUNKINGS } from "./chunkings.ts";
import { percentile } from "./metrics.ts";
import { BACKEND_STYLE, printBackendsReport, type BackendRow, type BackendsResult } from "./report.ts";

const { values: args } = parseArgs({
  options: { reps: { type: "string", default: "20" }, concurrency: { type: "string", default: "8" }, report: { type: "boolean", default: false }, file: { type: "string" } },
});

if (args.report) {
  const file = args.file ?? resultPath("retrieval/backends.json");
  printHeader("pgvector vs Qdrant", "same chunks and embeddings", []);
  printBackendsReport(loadSaved<BackendsResult>(file), file);
  process.exit(0);
}
const REPS = Number(args.reps);
const CONCURRENCY = Number(args.concurrency);

const { queries } = loadDataset("retrieval-queries.json", z.object({ queries: z.array(z.object({ id: z.string(), query: z.string() })) }));
const embedder = createEmbedder();
const stores: VectorStore[] = [new PgVectorStore(env.DATABASE_URL), new QdrantStore(env.QDRANT_URL)];
printHeader("pgvector vs Qdrant", `${CHUNKINGS.length} collections × ${stores.length} backends, ${queries.length} queries`, [
  ["latency", "dim", `${REPS} sequential passes over the queries, with and without a filter`],
  ["throughput", "dim", `${REPS * queries.length} queries at concurrency ${CONCURRENCY}`],
  ["backends", "dim", stores.map((s) => paint(BACKEND_STYLE[s.backend] ?? "reset", s.backend)).join(" · ")],
]);
const status = createStatus();
status.set("Embedding queries…");
const { vectors } = await embedder.embed(queries.map((q) => q.query), "eval.backends/queries");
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

const rows: BackendRow[] = [];
const total = CHUNKINGS.length * stores.length;
for (const { collection } of CHUNKINGS) {
  for (const store of stores) {
    const prefix = progressPrefix(rows.length + 1, total, `${collection} ${store.backend}`, 20);
    status.set(`${prefix}HNSW recall against an exact scan…`);
    const row: Record<string, unknown> = { collection, backend: store.backend, annRecallAt10: await annRecall(store, collection) };
    for (const mode of SEARCH_MODES) {
      const name = mode === "vector" ? "cosine" : mode;
      status.set(`${prefix}${name} latency…`);
      row[mode] = await latency(store, collection, { mode });
      status.set(`${prefix}${name} latency, filtered…`);
      row[`${mode}Filtered`] = await latency(store, collection, { mode, filter: { section: "learn" } });
      status.set(`${prefix}${name} throughput…`);
      row[`${mode}Qps`] = await throughput(store, collection, { mode });
    }
    const r = row as unknown as BackendRow;
    rows.push(r);
    status.log(
      `${prefix}cosine p50 ${r.vector.p50} ms · filtered ${r.vectorFiltered.p50} ms · hybrid p50 ${r.hybrid.p50} ms · ` +
        `QPS ${r.vectorQps} / ${r.hybridQps} · HNSW recall@10 ${r.annRecallAt10}`,
    );
  }
}
status.stop();
await Promise.all(stores.map((s) => s.close()));

// Write, index and storage figures come from eval:prepare; fall back to the published file on a trial run.
const ingestFile = [resultPath("retrieval/ingest.json"), new URL("../results/retrieval/ingest.json", import.meta.url).pathname].find((f) => existsSync(f));
const ingest = ingestFile ? loadSaved<{ reports: BackendsResult["ingest"] }>(ingestFile).reports : undefined;
const result: BackendsResult = { reps: REPS, concurrency: CONCURRENCY, rows, ingest };
const file = saveResult("retrieval/backends.json", result);
printBackendsReport({ ...result, date: new Date().toISOString() }, file);
