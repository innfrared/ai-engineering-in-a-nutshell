/**
 * Retrieval quality on the labelled test queries, for every chunk size × backend × search mode,
 * with results as returned (chunks) and collapsed to one chunk per document. Each query searches
 * the top 10 once; recall@1/5/10, nDCG@10, MRR, distinct documents and tokens retrieved all come
 * from that list.
 *
 *   npm run eval:prepare && npm run eval:retrieval
 *   npm run eval:retrieval -- --check-labels   # also ask a judge about retrieved, unlabelled documents
 *   npm run eval:retrieval -- --report          # re-print the last saved results, no database calls
 *   npm run eval:retrieval -- --report --answers  # … with what each setup retrieved per query
 */
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { createEmbedder } from "../../src/embeddings/embedder.ts";
import { chat } from "../../src/llm/chat.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { createJudge } from "../../src/llm/provider.ts";
import { countTextTokens } from "../../src/memory/tokens.ts";
import { PgVectorStore } from "../../src/retrieval/pg-store.ts";
import { QdrantStore } from "../../src/retrieval/qdrant-store.ts";
import { SEARCH_MODES } from "../../src/retrieval/types.ts";
import { describeProvider, loadDataset, mapLimit, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved, paint, progressPrefix } from "../terminal.ts";
import { bootstrapInterval, distinctDocs, mean, ndcgAtK, reciprocalRank, recallAtK } from "./metrics.ts";
import { CHUNKINGS } from "./chunkings.ts";
import { chunkLabel, MODE_LABEL, printLabelCheck, printQualityAnswers, printQualityHeader, printQualityReport, printQueries, type LabelCheck, type QualityResult, type QueryResult } from "./report.ts";

const { values: args } = parseArgs({
  options: {
    repeats: { type: "string", default: "3" },
    "check-labels": { type: "boolean", default: false },
    judge: { type: "string", default: "hosted" },
    report: { type: "boolean", default: false },
    answers: { type: "boolean", default: false },
    brief: { type: "boolean", default: false },
    file: { type: "string" },
  },
});

if (args.report) {
  const file = args.file ?? resultPath("retrieval/quality.json");
  const saved = loadSaved<QualityResult>(file);
  if (!("queries" in saved)) {
    console.log("This result was saved in an older format. Run the eval again to refresh it.");
    process.exit(1);
  }
  printQualityHeader(saved);
  if (!args.brief) printQueries(saved);
  printQualityReport(saved, file);
  if (args.answers) printQualityAnswers(saved);
  const labels = resultPath("retrieval/label-check.json");
  try {
    printLabelCheck(loadSaved<LabelCheck>(labels), saved, labels);
  } catch {}
  process.exit(0);
}

// Hybrid fusion produces tied scores that Qdrant orders differently from run to run, so each
// configuration runs several times and reports how many queries changed.
const REPEATS = Number(args.repeats);
const K = 10;

const Dataset = z.object({
  corpus: z.string(),
  queries: z.array(z.object({ id: z.string(), query: z.string(), kind: z.enum(["paraphrase", "identifier", "concept"]), relevant: z.array(z.string()).min(1) })),
});
const { corpus, queries } = loadDataset("retrieval-queries.json", Dataset);

const embedder = createEmbedder();
const stores = [new PgVectorStore(env.DATABASE_URL), new QdrantStore(env.QDRANT_URL)];
const meta: Pick<QualityResult, "corpus" | "embeddingModel" | "repeats" | "queries" | "chunkings"> = {
  corpus,
  embeddingModel: embedder.model,
  repeats: REPEATS,
  queries,
  chunkings: CHUNKINGS.map((c) => ({ collection: c.collection, maxTokens: c.maxTokens, overlapTokens: c.overlapTokens })),
};
printQualityHeader(meta);
if (!args.brief) printQueries(meta);
const status = createStatus();
status.set("Embedding queries…");
// Embed each query once; every configuration searches with the same vector.
const { vectors } = await embedder.embed(queries.map((q) => q.query), "eval.retrieval/queries");

/** The first chunk text seen for each (query, document), for the label check. */
const excerpts = new Map<string, { title: string; text: string }>();

const runs: QualityResult["runs"] = [];
const groups = CHUNKINGS.flatMap(({ collection }) => stores.flatMap((store) => [false, true].map((distinct) => ({ collection, store, distinct }))));
for (const [g, { collection, store, distinct }] of groups.entries()) {
  const prefix = progressPrefix(g + 1, groups.length, `${chunkLabel(collection)} · ${store.backend} · ${distinct ? "one per page" : "chunks"}`, 40);
  const line: string[] = [];
  for (const mode of SEARCH_MODES) {
    const repeats: QueryResult[][] = [];
    for (let r = 0; r < REPEATS; r++) {
      status.set(`${prefix}${MODE_LABEL[mode]}, repeat ${r + 1}/${REPEATS}…`);
      const perQuery: QueryResult[] = [];
      for (const [i, q] of queries.entries()) {
        const hits = await store.search(collection, { vector: vectors[i]!, text: q.query, k: K, mode, distinctDocuments: distinct });
        const docs = hits.map((h) => h.docPath);
        for (const h of hits) if (!excerpts.has(`${q.id} ${h.docPath}`)) excerpts.set(`${q.id} ${h.docPath}`, { title: h.title, text: h.text });
        perQuery.push({
          id: q.id,
          recall1: recallAtK(docs, q.relevant, 1),
          recall5: recallAtK(docs, q.relevant, 5),
          recall10: recallAtK(docs, q.relevant, 10),
          ndcg10: ndcgAtK(docs, q.relevant, 10),
          rr: reciprocalRank(docs, q.relevant),
          distinct5: distinctDocs(docs, 5),
          tokens5: hits.slice(0, 5).reduce((n, h) => n + countTextTokens(h.text), 0),
          top: docs,
        });
      }
      repeats.push(perQuery);
    }
    const first = repeats[0]!;
    const recall5 = first.map((p) => p.recall5);
    runs.push({
      collection,
      backend: store.backend,
      mode,
      distinct,
      summary: {
        recall1: mean(first.map((p) => p.recall1)),
        recall5: mean(recall5),
        recall5Interval: bootstrapInterval(recall5),
        recall10: mean(first.map((p) => p.recall10)),
        ndcg10: mean(first.map((p) => p.ndcg10)),
        mrr: mean(first.map((p) => p.rr)),
        distinct5: mean(first.map((p) => p.distinct5)),
        tokens5: mean(first.map((p) => p.tokens5)),
        unstableQueries: queries.filter((_, i) => new Set(repeats.map((pq) => pq[i]!.top.join())).size > 1).length,
      },
      perQuery: first,
    });
    line.push(`${MODE_LABEL[mode]} ${mean(recall5).toFixed(2)}`);
  }
  status.log(`${prefix}${paint("dim", "found in top 5:")} ${line.join(paint("dim", " · "))}`);
}
status.stop();
await Promise.all(stores.map((s) => s.close()));
const result: QualityResult = { ...meta, runs };
const file = saveResult("retrieval/quality.json", result);
printQualityReport({ ...result, date: new Date().toISOString() }, file);

if (args["check-labels"]) {
  // Pool the top 5 of every setup and ask a judge about each retrieved document that is not
  // labelled relevant: labels written by hand miss pages, and a missed page counts as a failure.
  const judge = createJudge(args.judge);
  const pooled = queries.flatMap((q) => {
    const docs = new Set(runs.flatMap((r) => r.perQuery.find((p) => p.id === q.id)!.top.slice(0, 5)));
    return [...docs].filter((d) => !q.relevant.includes(d)).map((doc) => ({ q, doc }));
  });
  const progress = createStatus();
  let done = 0;
  const verdicts = await mapLimit(pooled, 8, async ({ q, doc }) => {
    progress.set(`Checking labels: ${++done}/${pooled.length} unlabelled documents…`);
    const excerpt = excerpts.get(`${q.id} ${doc}`)!;
    const ask = () => chat(
      judge,
      {
        messages: [
          {
            role: "system",
            content:
              'You judge search results for a documentation search engine. Given a user query and an excerpt from one documentation page, decide whether that page answers the query. "relevant": a user with this query would want this page as a main answer. "partly": related or useful background, but not what they asked. "no": not about it. Reply as JSON.',
          },
          { role: "user", content: `<query>${q.query}</query>\n<page>${doc} — ${excerpt.title}</page>\n<excerpt>\n${excerpt.text.slice(0, 1500)}\n</excerpt>` },
        ],
        response_format: {
          type: "json_schema",
          json_schema: { name: "verdict", strict: true, schema: { type: "object", properties: { verdict: { type: "string", enum: ["relevant", "partly", "no"] }, reason: { type: "string" } }, required: ["verdict", "reason"], additionalProperties: false } },
        },
      },
      { tag: `eval.retrieval/labels/${q.id}` },
    );
    // A network error on one page should not lose the other verdicts: retry, then skip it.
    for (let attempt = 1; ; attempt++) {
      try {
        const v = JSON.parse((await ask()).text) as { verdict: "relevant" | "partly" | "no"; reason: string };
        return { query: q.id, doc, ...v };
      } catch (e) {
        if (attempt === 3) return { query: q.id, doc, verdict: "error" as const, reason: (e as Error).message };
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  });
  progress.stop();
  const failed = verdicts.filter((v) => v.verdict === "error").length;
  const check: LabelCheck = {
    judge: describeProvider(judge),
    checked: verdicts.length - failed,
    failed,
    ...(failed && { failedReason: [...new Set(verdicts.filter((v) => v.verdict === "error").map((v) => v.reason))].join("; ") }),
    verdicts: verdicts.filter((v): v is LabelCheck["verdicts"][number] => v.verdict === "relevant" || v.verdict === "partly"),
    hostedSpendUSD: totalSpend(),
  };
  const labelsFile = saveResult("retrieval/label-check.json", check);
  printLabelCheck(check, { ...result }, labelsFile);
}
