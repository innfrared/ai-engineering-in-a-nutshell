/**
 * RAG evaluation on the golden set, in one command:
 *   - retrieval: hit rate@k (any expected source in the top k), recall@k, MRR
 *   - answers: claim-level faithfulness to the retrieved sources, citation validity, and whether
 *     the answer cites an expected source
 * for the baseline and each retrieval improvement (cumulative).
 *
 *   npm run eval:rag                       # all variants, with answers (hosted generator + judge)
 *   npm run eval:rag -- --no-answers       # retrieval metrics only
 */
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { createEmbedder } from "../../src/embeddings/embedder.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { createProvider } from "../../src/llm/provider.ts";
import { ChatService } from "../../src/memory/chat-service.ts";
import { RedisMemoryStore } from "../../src/memory/redis-store.ts";
import { questionWithSources, RAG_SYSTEM_PROMPT } from "../../src/rag/prompt.ts";
import { createCrossEncoderReranker } from "../../src/rag/reranker.ts";
import { createRetriever, type RetrievalOptions } from "../../src/rag/retriever.ts";
import { toSources } from "../../src/rag/sources.ts";
import { PgVectorStore } from "../../src/retrieval/pg-store.ts";
import { describeProvider, loadDataset, median, saveResult } from "../shared.ts";
import { recallAtK, reciprocalRank } from "../retrieval/metrics.ts";
import { judgeFaithfulness } from "./faithfulness.ts";

/** Each variant adds one improvement to the previous one. */
const VARIANTS: Record<string, RetrievalOptions> = {
  baseline: { k: 5, mode: "hybrid", rewrite: false, rerank: false, candidates: 20 },
  rerank: { k: 5, mode: "hybrid", rewrite: false, rerank: true, candidates: 20 },
  "rerank+rewrite": { k: 5, mode: "hybrid", rewrite: true, rerank: true, candidates: 20 },
};

const { values: args } = parseArgs({
  options: {
    variants: { type: "string", default: Object.keys(VARIANTS).join(",") },
    provider: { type: "string", default: "hosted" },
    collection: { type: "string", default: env.SEARCH_COLLECTION },
    "no-answers": { type: "boolean", default: false },
    only: { type: "string" },
  },
});
const variantNames = args.variants.split(",");
if (!variantNames.every((v) => v in VARIANTS)) throw new Error(`--variants must be a subset of ${Object.keys(VARIANTS).join(",")}`);

const Golden = z.object({ corpus: z.string(), questions: z.array(z.object({ id: z.string(), question: z.string(), expectedSources: z.array(z.string()).min(1) })) });
const golden = loadDataset("rag-golden.json", Golden);
const questions = args.only ? golden.questions.filter((q) => args.only!.split(",").includes(q.id)) : golden.questions;

const provider = createProvider(args.provider);
const judge = createProvider("hosted", { model: env.JUDGE_MODEL, reasoningEffort: "low" });
const store = new PgVectorStore(env.DATABASE_URL);
const retrieve = createRetriever({ embedder: createEmbedder(), store, collection: args.collection, provider, reranker: createCrossEncoderReranker(), domain: env.CORPUS_NAME });
const memory = args["no-answers"] ? null : await RedisMemoryStore.connect(env.REDIS_URL, 3600);
const userId = `eval-rag-${randomUUID().slice(0, 8)}`;
const mean = (xs: number[]) => (xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(3) : null);

const results = [];
for (const name of variantNames) {
  const options = VARIANTS[name]!;
  const rows: Record<string, unknown>[] = [];
  for (const q of questions) {
    const r = await retrieve(q.question, [], options);
    const docs = r.hits.map((h) => h.docPath);
    const row: Record<string, unknown> = {
      id: q.id,
      hit: q.expectedSources.some((s) => docs.includes(s)) ? 1 : 0,
      recall: recallAtK(docs, q.expectedSources, options.k),
      rr: reciprocalRank(docs, q.expectedSources),
      retrievalMs: r.timings.rewriteMs + r.timings.searchMs + r.timings.rerankMs,
      queries: r.queries,
      retrieved: docs,
    };

    if (memory) {
      // Answer through the real chat pipeline, with this retrieval result as its knowledge.
      const sources = toSources(r.hits, env.CORPUS_BASE_URL);
      const service = new ChatService({
        store: memory,
        provider,
        limits: { windowTurns: env.MEMORY_WINDOW_TURNS, tokenLimit: env.CONTEXT_TOKEN_LIMIT, summaryTokenLimit: env.SUMMARY_TOKEN_LIMIT },
        knowledge: { retrieve: async () => ({ sources, queries: r.queries, costUSD: r.costUSD }), render: questionWithSources },
        systemPrompt: RAG_SYSTEM_PROMPT,
      });
      const sessionId = `${name}-${q.id}`;
      const turn = await service.reply({ userId, sessionId, message: q.question, mode: "none", useFacts: false });
      await memory.deleteSession(userId, sessionId);
      const f = await judgeFaithfulness(judge, q.question, turn.reply, turn.sources, `eval.rag/${name}/${q.id}/judge`);
      Object.assign(row, {
        faithfulness: f.score,
        unsupported: f.claims.filter((c) => !c.supported).map((c) => c.claim),
        citedExpected: turn.citations.cited.some((s) => q.expectedSources.includes(s.docPath)) ? 1 : 0,
        invalidCitations: turn.citations.invalid.length,
        answer: turn.reply,
        answerCostUSD: turn.usage.costUSD,
      });
    }
    rows.push(row);
    console.log(`  ${name.padEnd(15)} ${q.id} hit ${row.hit} recall ${(row.recall as number).toFixed(2)}${memory ? ` faithfulness ${row.faithfulness === null ? "n/a" : (row.faithfulness as number).toFixed(2)}` : ""}`);
  }

  const num = (k: string) => rows.map((r) => r[k]).filter((v): v is number => typeof v === "number");
  const summary = {
    hitRate: mean(num("hit")),
    recall: mean(num("recall")),
    mrr: mean(num("rr")),
    medianRetrievalMs: Math.round(median(num("retrievalMs"))),
    ...(memory && {
      faithfulness: mean(num("faithfulness")),
      fullyFaithful: rows.filter((r) => r.faithfulness === 1).length,
      citedExpected: mean(num("citedExpected")),
      invalidCitations: num("invalidCitations").reduce((a, b) => a + b, 0),
      answerCostUSD: +num("answerCostUSD").reduce((a, b) => a + b, 0).toFixed(5),
    }),
  };
  results.push({ variant: name, options, summary, rows });
}
await store.close();
await memory?.close();

console.log(`\nvariant          hit@5  recall@5  MRR   retrieval ms${args["no-answers"] ? "" : "  faithfulness  fully faithful  cites expected  invalid citations"}`);
for (const { variant, summary: s } of results) {
  const answers = "faithfulness" in s ? `  ${String(s.faithfulness).padEnd(12)}  ${`${s.fullyFaithful}/${questions.length}`.padEnd(14)}  ${String(s.citedExpected).padEnd(14)}  ${s.invalidCitations}` : "";
  console.log(`${variant.padEnd(16)} ${String(s.hitRate).padEnd(5)}  ${String(s.recall).padEnd(8)}  ${String(s.mrr).padEnd(5)} ${String(s.medianRetrievalMs).padStart(6)}${answers}`);
}
const file = saveResult(`rag/${args["no-answers"] ? "retrieval-only" : provider.name}${args.only ? ".partial" : ""}.json`, {
  corpus: golden.corpus,
  collection: args.collection,
  generator: describeProvider(provider),
  judge: describeProvider(judge),
  results,
});
console.log(`\nHosted spend: $${totalSpend().toFixed(4)} → ${file}`);
