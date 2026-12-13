/**
 * pgvector vs Qdrant on the same chunks and embeddings: query latency per search mode, throughput
 * under concurrency, HNSW recall against an exact scan, filtered search at several selectivities
 * (does the approximate index still return the right chunks, and enough of them, when a filter
 * keeps only a small share of the collection?), and the ingestion and storage figures recorded
 * by eval:prepare.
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
import { chunkDocument } from "../../src/retrieval/chunker.ts";
import { readMarkdownFolder } from "../../src/retrieval/ingest.ts";
import { EVAL_CORPUS, loadDataset, mapLimit, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved, paint, printHeader, progressPrefix } from "../terminal.ts";
import { CHUNKINGS } from "./chunkings.ts";
import { percentile } from "./metrics.ts";
import { BACKEND_STYLE, printBackendsReport, type BackendRow, type BackendsResult } from "./report.ts";

const { values: args } = parseArgs({
  options: {
    reps: { type: "string", default: "20" },
    concurrency: { type: "string", default: "8" },
    report: { type: "boolean", default: false },
    brief: { type: "boolean", default: false },
    file: { type: "string" },
  },
});

if (args.report) {
  const file = args.file ?? resultPath("retrieval/backends.json");
  printHeader("pgvector vs Qdrant", "same chunks and embeddings", []);
  printBackendsReport(loadSaved<BackendsResult>(file), file);
  process.exit(0);
}
const REPS = Number(args.reps);
const CONCURRENCY = Number(args.concurrency);

/**
 * Filters of decreasing selectivity, by document path prefix. An approximate index with a
 * selective filter is where search quietly degrades: the graph walk finds too few matching
 * neighbours and returns fewer than k results, or the wrong ones.
 */
const FILTERS = [
  { name: "learn pages", prefix: "learn/" },
  { name: "react-dom reference", prefix: "reference/react-dom/" },
  { name: "lint rules", prefix: "reference/eslint-plugin-react-hooks/" },
  { name: "server components", prefix: "reference/rsc/" },
  { name: "one page (useState)", prefix: "reference/react/useState.md" },
];

const { queries } = loadDataset("retrieval-queries.json", z.object({ queries: z.array(z.object({ id: z.string(), query: z.string() })) }));
const embedder = createEmbedder();
const stores: VectorStore[] = [new PgVectorStore(env.DATABASE_URL), new QdrantStore(env.QDRANT_URL)];
printHeader("pgvector vs Qdrant", `${CHUNKINGS.length} collections × ${stores.length} backends, ${queries.length} queries`, [
  ["latency", "dim", `${REPS} passes over the queries, one at a time, per search mode`],
  ["throughput", "dim", `${REPS * queries.length} queries, ${CONCURRENCY} at a time`],
  ["filters", "dim", `${FILTERS.length} filters from broad to one page, each checked against an exact filtered scan`],
  ["backends", "dim", stores.map((s) => paint(BACKEND_STYLE[s.backend] ?? "reset", s.backend)).join(" · ")],
]);
if (!args.brief) printFilterSets();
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

/** Chunks per document for each chunk size, from the same chunker ingestion uses. */
const documents = await readMarkdownFolder(EVAL_CORPUS.dir);
const chunksPerDoc = new Map(CHUNKINGS.map((c) => [c.collection, new Map(documents.map((d) => [d.path, chunkDocument(d, c).length]))]));

/**
 * For each filter: the share of the collection it keeps, and, over all queries, how much of the
 * exact filtered top 10 the approximate search returns and how often it returns too few results.
 */
async function filteredQuality(store: VectorStore, collection: string) {
  const perDoc = chunksPerDoc.get(collection)!;
  const total = [...perDoc.values()].reduce((a, b) => a + b, 0);
  const results = [];
  for (const f of FILTERS) {
    const docPaths = [...perDoc.keys()].filter((p) => p.startsWith(f.prefix));
    const matching = docPaths.reduce((n, p) => n + perDoc.get(p)!, 0);
    const filter = { docPaths };
    let overlap = 0;
    let short = 0;
    const ms: number[] = [];
    for (let i = 0; i < queries.length; i++) {
      const t = performance.now();
      const approx = await store.search(collection, queryAt(i, { k: 10, filter }));
      ms.push(performance.now() - t);
      const exact = await store.search(collection, queryAt(i, { k: 10, filter, exact: true }));
      const ids = new Set(approx.map((h) => h.id));
      overlap += exact.length ? exact.filter((h) => ids.has(h.id)).length / exact.length : 1;
      if (approx.length < Math.min(10, matching)) short++;
    }
    results.push({ name: f.name, prefix: f.prefix, documents: docPaths.length, chunks: matching, share: matching / total, recall: +(overlap / queries.length).toFixed(3), shortResults: short, p50: +percentile(ms, 50).toFixed(2) });
  }
  return results;
}

/** The filters, for the report: what each keeps. */
function printFilterSets() {
  console.log(paint("bold", "Filters tested") + paint("dim", "  ·  by document path, from broad to a single page"));
  for (const f of FILTERS) console.log(`  ${f.name.padEnd(22)} ${paint("dim", f.prefix)}`);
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
      status.set(`${prefix}${name} throughput…`);
      row[`${mode}Qps`] = await throughput(store, collection, { mode });
    }
    status.set(`${prefix}filtered search against an exact filtered scan…`);
    row.filters = await filteredQuality(store, collection);
    const r = row as unknown as BackendRow;
    rows.push(r);
    const worst = r.filters.reduce((a, f) => (f.recall < a.recall ? f : a), r.filters[0]!);
    status.log(
      `${prefix}vector ${r.vector.p50} ms · keyword ${r.keyword.p50} ms · hybrid ${r.hybrid.p50} ms (median)  ·  ` +
        `index finds ${Math.round(r.annRecallAt10 * 100)}% of the exact top 10, ${Math.round(worst.recall * 100)}% with the tightest filter`,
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
