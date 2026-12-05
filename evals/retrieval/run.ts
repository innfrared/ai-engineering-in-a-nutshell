/**
 * Retrieval quality on the labelled test queries: recall@5 and MRR (document level) for every
 * chunk size × backend × mode, plus the top-5 documents per query for side-by-side comparison.
 *
 *   npm run eval:prepare && npm run eval:retrieval
 */
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { createEmbedder } from "../../src/embeddings/embedder.ts";
import { PgVectorStore } from "../../src/retrieval/pg-store.ts";
import { QdrantStore } from "../../src/retrieval/qdrant-store.ts";
import { SEARCH_MODES } from "../../src/retrieval/types.ts";
import { loadDataset, saveResult } from "../shared.ts";
import { recallAtK, reciprocalRank } from "./metrics.ts";
import { CHUNKINGS } from "./chunkings.ts";

const { values: args } = parseArgs({ options: { k: { type: "string", default: "5" }, repeats: { type: "string", default: "5" } } });
const K = Number(args.k);
// Hybrid fusion produces tied scores that a backend may order differently from run to run, so
// each configuration runs several times and reports the mean and the range.
const REPEATS = Number(args.repeats);

const Dataset = z.object({
  corpus: z.string(),
  queries: z.array(z.object({ id: z.string(), query: z.string(), kind: z.enum(["paraphrase", "identifier"]), relevant: z.array(z.string()).min(1) })),
});
const { corpus, queries } = loadDataset("retrieval-queries.json", Dataset);

const embedder = createEmbedder();
const stores = [new PgVectorStore(env.DATABASE_URL), new QdrantStore(env.QDRANT_URL)];
// Embed each query once; every configuration searches with the same vector.
const { vectors } = await embedder.embed(queries.map((q) => q.query), "eval.retrieval/queries");

interface QueryResult { id: string; kind: string; recall: number; rr: number; top: string[] }
interface Run { collection: string; backend: string; mode: string; summary: Record<string, number | number[]>; perQuery: QueryResult[] }

const runs: Run[] = [];
for (const { collection } of CHUNKINGS) {
  for (const store of stores) {
    for (const mode of SEARCH_MODES) {
      const repeats: QueryResult[][] = [];
      for (let r = 0; r < REPEATS; r++) {
        const perQuery: QueryResult[] = [];
        for (const [i, q] of queries.entries()) {
          const hits = await store.search(collection, { vector: vectors[i]!, text: q.query, k: K, mode });
          const docs = hits.map((h) => h.docPath);
          perQuery.push({ id: q.id, kind: q.kind, recall: recallAtK(docs, q.relevant, K), rr: reciprocalRank(docs, q.relevant), top: docs });
        }
        repeats.push(perQuery);
      }
      const mean = (xs: number[]) => +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(3);
      const recalls = repeats.map((pq) => mean(pq.map((p) => p.recall)));
      const all = repeats.flat();
      const summary = {
        recall: mean(recalls),
        recallRange: [Math.min(...recalls), Math.max(...recalls)],
        mrr: mean(all.map((p) => p.rr)),
        recallParaphrase: mean(all.filter((p) => p.kind === "paraphrase").map((p) => p.recall)),
        recallIdentifier: mean(all.filter((p) => p.kind === "identifier").map((p) => p.recall)),
        unstableQueries: queries.filter((_, i) => new Set(repeats.map((pq) => pq[i]!.top.join())).size > 1).length,
      };
      runs.push({ collection, backend: store.backend, mode, summary, perQuery: repeats[0]! });
      const range = summary.recallRange[0] === summary.recallRange[1] ? "" : ` (range ${summary.recallRange[0]!.toFixed(2)}–${summary.recallRange[1]!.toFixed(2)})`;
      console.log(
        `${collection.padEnd(9)} ${store.backend.padEnd(8)} ${mode.padEnd(6)} recall@${K} ${summary.recall.toFixed(2)}${range}  MRR ${summary.mrr.toFixed(2)}  ` +
          `paraphrase ${summary.recallParaphrase.toFixed(2)} · identifier ${summary.recallIdentifier.toFixed(2)}${summary.unstableQueries ? ` · ${summary.unstableQueries} queries vary between runs` : ""}`,
      );
    }
  }
}

// Queries where cosine and hybrid disagree, on the baseline collection.
const base = (backend: string, mode: string) => runs.find((r) => r.collection === "k8s_512" && r.backend === backend && r.mode === mode)!;
for (const backend of ["pgvector", "qdrant"]) {
  console.log(`\nk8s_512 ${backend}: queries where vector and hybrid differ in recall@${K}`);
  for (const [i, q] of queries.entries()) {
    const v = base(backend, "vector").perQuery[i]!;
    const h = base(backend, "hybrid").perQuery[i]!;
    if (v.recall !== h.recall) console.log(`  ${q.id.padEnd(24)} vector ${v.recall.toFixed(2)} → hybrid ${h.recall.toFixed(2)}`);
  }
}

await Promise.all(stores.map((s) => s.close()));
console.log(`\n→ ${saveResult("retrieval/quality.json", { corpus, embeddingModel: embedder.model, k: K, repeats: REPEATS, runs })}`);
