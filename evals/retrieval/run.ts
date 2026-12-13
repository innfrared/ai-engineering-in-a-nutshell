/**
 * Retrieval quality on the labelled test queries: recall@5 and MRR (document level) for every
 * chunk size × backend × mode, plus the top-5 documents per query for side-by-side comparison.
 *
 *   npm run eval:prepare && npm run eval:retrieval
 *   npm run eval:retrieval -- --report     # re-print the last saved results, no database calls
 */
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { createEmbedder } from "../../src/embeddings/embedder.ts";
import { PgVectorStore } from "../../src/retrieval/pg-store.ts";
import { QdrantStore } from "../../src/retrieval/qdrant-store.ts";
import { SEARCH_MODES } from "../../src/retrieval/types.ts";
import { EVAL_CORPUS, loadDataset, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved, paint, printHeader, progressPrefix } from "../terminal.ts";
import { recallAtK, reciprocalRank } from "./metrics.ts";
import { CHUNKINGS } from "./chunkings.ts";
import { BACKEND_STYLE, printQualityReport, type QualityResult, type QueryResult } from "./report.ts";

const { values: args } = parseArgs({
  options: { k: { type: "string", default: "5" }, repeats: { type: "string", default: "5" }, report: { type: "boolean", default: false }, file: { type: "string" } },
});

if (args.report) {
  const file = args.file ?? resultPath("retrieval/quality.json");
  const saved = loadSaved<QualityResult>(file);
  printHeader("Retrieval quality", "cosine vs hybrid, by chunk size and backend", [["corpus", "dim", saved.corpus]]);
  printQualityReport(saved, EVAL_CORPUS.collection, file);
  process.exit(0);
}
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
const kinds = (kind: string) => queries.filter((q) => q.kind === kind).length;
printHeader("Retrieval quality", `${queries.length} queries × ${CHUNKINGS.length} chunk sizes × ${stores.length} backends × ${SEARCH_MODES.length} modes, ${REPEATS} repeats`, [
  ["corpus", "dim", corpus],
  ["queries", "dim", `${kinds("paraphrase")} paraphrases · ${kinds("identifier")} exact identifiers`],
  ["embedder", "dim", `${embedder.model} (queries embedded once)`],
  ["backends", "dim", stores.map((s) => paint(BACKEND_STYLE[s.backend] ?? "reset", s.backend)).join(" · ")],
]);
const status = createStatus();
status.set("Embedding queries…");
// Embed each query once; every configuration searches with the same vector.
const { vectors } = await embedder.embed(queries.map((q) => q.query), "eval.retrieval/queries");

const runs: QualityResult["runs"] = [];
const total = CHUNKINGS.length * stores.length * SEARCH_MODES.length;
for (const { collection } of CHUNKINGS) {
  for (const store of stores) {
    for (const mode of SEARCH_MODES) {
      const label = `${collection} ${store.backend} ${mode === "vector" ? "cosine" : mode}`;
      const prefix = progressPrefix(runs.length + 1, total, label, 26);
      const repeats: QueryResult[][] = [];
      for (let r = 0; r < REPEATS; r++) {
        status.set(`${prefix}repeat ${r + 1}/${REPEATS}…`);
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
      const range = summary.recallRange[0] === summary.recallRange[1] ? "" : paint("dim", ` (${summary.recallRange[0]!.toFixed(2)}–${summary.recallRange[1]!.toFixed(2)})`);
      status.log(
        `${prefix}recall@${K} ${summary.recall.toFixed(2)}${range}  MRR ${summary.mrr.toFixed(2)}` +
          (summary.unstableQueries ? paint("yellow", `  ${summary.unstableQueries} queries vary between repeats`) : ""),
      );
    }
  }
}
status.stop();

await Promise.all(stores.map((s) => s.close()));
const result: QualityResult = { corpus, embeddingModel: embedder.model, k: K, repeats: REPEATS, runs };
const file = saveResult("retrieval/quality.json", result);
printQualityReport({ ...result, date: new Date().toISOString() }, EVAL_CORPUS.collection, file);
