/**
 * Hand-written RAG vs the LangChain rebuild on the golden set: same index, same prompt, same
 * models, same judge. Compares retrieval (hit rate, recall), answers (faithfulness, citations),
 * latency, LLM calls, tokens and cost. With LANGSMITH_TRACING=true both runs are traced.
 *
 *   npm run eval:langchain
 */
import { parseArgs } from "node:util";
import { traceable } from "langsmith/traceable";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { createEmbedder } from "../../src/embeddings/embedder.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { createProvider } from "../../src/llm/provider.ts";
import { chatModel } from "../../src/langchain/models.ts";
import { buildRagChain, buildRetriever, UsageCollector } from "../../src/langchain/rag-chain.ts";
import { answerQuestion } from "../../src/rag/answer.ts";
import { createCrossEncoderReranker } from "../../src/rag/reranker.ts";
import { createRetriever, DEFAULT_RETRIEVAL } from "../../src/rag/retriever.ts";
import { extractCitations, type Source } from "../../src/rag/sources.ts";
import { PgVectorStore } from "../../src/retrieval/pg-store.ts";
import { judgeFaithfulness } from "../rag/faithfulness.ts";
import { recallAtK } from "../retrieval/metrics.ts";
import { describeProvider, loadDataset, median, saveResult } from "../shared.ts";

const { values: args } = parseArgs({ options: { only: { type: "string" }, provider: { type: "string", default: "hosted" } } });
const Golden = z.object({ questions: z.array(z.object({ id: z.string(), question: z.string(), expectedSources: z.array(z.string()) })) });
const all = loadDataset("rag-golden.json", Golden).questions;
const questions = args.only ? all.filter((q) => args.only!.split(",").includes(q.id)) : all;

const provider = createProvider(args.provider);
const judge = createProvider("hosted", { model: env.JUDGE_MODEL, reasoningEffort: "low" });
const embedder = createEmbedder();
const store = new PgVectorStore(env.DATABASE_URL);
const reranker = createCrossEncoderReranker();
const K = 5;

// Hand-written: rewrite (standalone + doc-term queries) → hybrid per query → RRF → cross-encoder.
const retrieve = createRetriever({ embedder, store, collection: env.SEARCH_COLLECTION, provider, reranker, domain: env.CORPUS_NAME });
const handWritten = traceable(
  async (question: string) => {
    const a = await answerQuestion({ retrieve, provider, baseUrl: env.CORPUS_BASE_URL }, question, { ...DEFAULT_RETRIEVAL, k: K });
    return { answer: a.answer, sources: a.sources, costUSD: a.costUSD, llmCalls: 2 };
  },
  { name: "hand-written-rag", run_type: "chain" },
);

// LangChain: MultiQueryRetriever (3 LLM-written variants, union) → ContextualCompressionRetriever (same cross-encoder).
const llm = chatModel(provider);
const chain = buildRagChain(buildRetriever({ embedder, store, collection: env.SEARCH_COLLECTION, reranker, llm }, { k: K, rerank: true, multiQuery: true, candidates: 20 }), llm, { baseUrl: env.CORPUS_BASE_URL, topK: K });
const langChain = async (question: string) => {
  const usage = new UsageCollector(provider.model);
  const r = await chain.invoke({ question }, { callbacks: [usage], runName: "langchain-rag" });
  return { answer: r.answer, sources: r.sources as Source[], costUSD: usage.costUSD, llmCalls: usage.calls };
};

const implementations = { "hand-written": handWritten, langchain: langChain };
const mean = (xs: number[]) => +(xs.reduce((a, b) => a + b, 0) / Math.max(xs.length, 1)).toFixed(3);
const results = [];

for (const [name, run] of Object.entries(implementations)) {
  const rows = [];
  for (const q of questions) {
    const started = performance.now();
    const r = await run(q.question);
    const latencyMs = performance.now() - started;
    const docs = r.sources.map((s) => s.docPath);
    const citations = extractCitations(r.answer, r.sources);
    const f = await judgeFaithfulness(judge, q.question, r.answer, r.sources, `eval.langchain/${name}/${q.id}/judge`);
    rows.push({
      id: q.id,
      hit: q.expectedSources.some((s) => docs.includes(s)) ? 1 : 0,
      recall: recallAtK(docs, q.expectedSources, K),
      faithfulness: f.score,
      citedExpected: citations.cited.some((s) => q.expectedSources.includes(s.docPath)) ? 1 : 0,
      invalidCitations: citations.invalid.length,
      latencyMs,
      llmCalls: r.llmCalls,
      costUSD: r.costUSD,
      unsupported: f.claims.filter((c) => !c.supported).map((c) => c.claim),
      answer: r.answer,
    });
    console.log(`  ${name.padEnd(12)} ${q.id} hit ${rows.at(-1)!.hit} faithfulness ${f.score?.toFixed(2) ?? "n/a"} ${Math.round(latencyMs)}ms`);
  }
  const summary = {
    hitRate: mean(rows.map((r) => r.hit)),
    recall: mean(rows.map((r) => r.recall)),
    faithfulness: mean(rows.flatMap((r) => (r.faithfulness === null ? [] : [r.faithfulness]))),
    citedExpected: mean(rows.map((r) => r.citedExpected)),
    invalidCitations: rows.reduce((n, r) => n + r.invalidCitations, 0),
    medianLatencyMs: Math.round(median(rows.map((r) => r.latencyMs))),
    llmCallsPerQuestion: mean(rows.map((r) => r.llmCalls)),
    costUSD: +rows.reduce((n, r) => n + r.costUSD, 0).toFixed(5),
  };
  results.push({ implementation: name, summary, rows });
}
await store.close();

console.log("\nimplementation  hit@5  recall@5  faithfulness  cites expected  invalid  median latency  LLM calls/q  cost (20 q)");
for (const { implementation, summary: s } of results) {
  console.log(`${implementation.padEnd(15)} ${String(s.hitRate).padEnd(5)}  ${String(s.recall).padEnd(8)}  ${String(s.faithfulness).padEnd(12)}  ${String(s.citedExpected).padEnd(14)}  ${String(s.invalidCitations).padEnd(7)}  ${String(s.medianLatencyMs).padStart(9)} ms  ${String(s.llmCallsPerQuestion).padEnd(11)}  $${s.costUSD}`);
}
const file = saveResult(`langchain/compare${args.only ? ".partial" : ""}.json`, { generator: describeProvider(provider), judge: describeProvider(judge), tracing: process.env.LANGSMITH_TRACING === "true", results });
console.log(`\nHosted spend: $${totalSpend().toFixed(4)} → ${file}`);
