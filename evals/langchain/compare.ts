/**
 * Hand-written RAG vs the LangChain rebuild on the golden set: same index, same prompt, same
 * models, same judge. Compares retrieval (hit rate, recall), answers (faithfulness, citations),
 * latency, LLM calls, tokens and cost. With LANGSMITH_TRACING=true both runs are traced.
 *
 *   npm run eval:langchain
 *   npm run eval:langchain -- --report     # re-print the last saved results, no model calls
 */
import { parseArgs } from "node:util";
import { traceable } from "langsmith/traceable";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { createEmbedder } from "../../src/embeddings/embedder.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { createJudge, createProvider } from "../../src/llm/provider.ts";
import { chatModel } from "../../src/langchain/models.ts";
import { buildRagChain, buildRetriever, UsageCollector } from "../../src/langchain/rag-chain.ts";
import { answerQuestion } from "../../src/rag/answer.ts";
import { createCrossEncoderReranker } from "../../src/rag/reranker.ts";
import { createRetriever, DEFAULT_RETRIEVAL } from "../../src/rag/retriever.ts";
import { extractCitations, type Source } from "../../src/rag/sources.ts";
import { PgVectorStore } from "../../src/retrieval/pg-store.ts";
import { judgeFaithfulness } from "../rag/faithfulness.ts";
import { recallAtK } from "../retrieval/metrics.ts";
import { describeProvider, EVAL_CORPUS, loadDataset, median, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved, paint, progressPrefix } from "../terminal.ts";
import { printHeader, printReport, printRow, type Report, type Row } from "./report.ts";

const { values: args } = parseArgs({
  options: { only: { type: "string" }, provider: { type: "string", default: env.PROVIDER }, report: { type: "boolean", default: false }, file: { type: "string" } },
});

if (args.report) {
  const file = args.file ?? resultPath("langchain/compare.json");
  const report = loadSaved<Report>(file);
  printHeader(report, report.results[0]?.rows.length ?? 0);
  printReport(report, file);
  process.exit(0);
}
const Golden = z.object({ questions: z.array(z.object({ id: z.string(), question: z.string(), expectedSources: z.array(z.string()) })) });
const all = loadDataset("rag-golden.json", Golden).questions;
const questions = args.only ? all.filter((q) => args.only!.split(",").includes(q.id)) : all;

const provider = createProvider(args.provider);
const judge = createJudge();
const embedder = createEmbedder();
const store = new PgVectorStore(env.DATABASE_URL);
const reranker = createCrossEncoderReranker();
const K = 5;

// Hand-written: hybrid search → cross-encoder (single questions, so no conversation context).
const retrieve = createRetriever({ embedder, store, collection: EVAL_CORPUS.collection, reranker });
const handWritten = traceable(
  async (question: string) => {
    const a = await answerQuestion({ retrieve, provider, baseUrl: EVAL_CORPUS.baseUrl, topic: EVAL_CORPUS.topic }, question, { ...DEFAULT_RETRIEVAL, k: K });
    return { answer: a.answer, sources: a.sources, costUSD: a.costUSD, llmCalls: a.modelCalls };
  },
  { name: "hand-written-rag", run_type: "chain" },
);

// LangChain: MultiQueryRetriever (3 LLM-written variants, union) → ContextualCompressionRetriever (same cross-encoder).
const llm = chatModel(provider);
const chain = buildRagChain(buildRetriever({ embedder, store, collection: EVAL_CORPUS.collection, reranker, llm }, { k: K, rerank: true, multiQuery: true, candidates: 20 }), llm, { baseUrl: EVAL_CORPUS.baseUrl, topic: EVAL_CORPUS.topic, topK: K });
const langChain = async (question: string) => {
  const usage = new UsageCollector(provider.model);
  const r = await chain.invoke({ question }, { callbacks: [usage], runName: "langchain-rag" });
  return { answer: r.answer, sources: r.sources as Source[], costUSD: usage.costUSD, llmCalls: usage.calls };
};

const implementations = { "hand-written": handWritten, langchain: langChain };
const mean = (xs: number[]) => +(xs.reduce((a, b) => a + b, 0) / Math.max(xs.length, 1)).toFixed(3);
const results: Report["results"] = [];
const tracing = process.env.LANGSMITH_TRACING === "true";
printHeader({ generator: describeProvider(provider), judge: describeProvider(judge), tracing }, questions.length);
const status = createStatus();

for (const [name, run] of Object.entries(implementations)) {
  console.log(paint("bold", name));
  const rows: Row[] = [];
  for (const [i, q] of questions.entries()) {
    const prefix = `${progressPrefix(i + 1, questions.length, q.id, 5)}${name} · `;
    status.set(`${prefix}retrieving and answering…`);
    const started = performance.now();
    const r = await run(q.question);
    const latencyMs = performance.now() - started;
    const docs = r.sources.map((s) => s.docPath);
    const citations = extractCitations(r.answer, r.sources);
    status.set(`${prefix}judging faithfulness…`);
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
    status.clear();
    printRow(i + 1, questions.length, name, rows.at(-1)!);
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
  console.log();
}
status.stop();
await store.close();

const report: Report = { generator: describeProvider(provider), judge: describeProvider(judge), tracing, results };
const file = saveResult(`langchain/compare${args.only ? ".partial" : ""}.json`, report);
console.log(`Done in ${status.elapsed()}  ·  hosted spend $${totalSpend().toFixed(4)}`);
printReport({ ...report, date: new Date().toISOString() }, file);
