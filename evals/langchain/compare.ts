/**
 * Hand-written RAG vs the LangChain rebuild on the same questions: same index, same prompt, same
 * models, same judge. The questions are the RAG golden set (rag-golden.json: paraphrases,
 * identifiers, concepts and questions the docs do not cover), optionally plus the labelled
 * retrieval queries not already in it, each asked --trials times per implementation.
 * Code checks score retrieval (hit, recall@5), citations and abstention; a judge scores
 * faithfulness. Results
 * are averaged per question, with 95% bootstrap intervals over questions and a paired comparison
 * of the two implementations on each question. With LANGSMITH_TRACING=true both runs are traced.
 *
 *   docker compose up -d                                   # pgvector with the react_512 collection
 *   npm run eval:langchain                                 # the golden questions × 2 runs, local models
 *   npm run eval:langchain -- --provider hosted --judge hosted
 *   npm run eval:langchain -- --sets golden,retrieval      # also the retrieval queries not in the golden set
 *   npm run eval:langchain -- --only g01,unanswerable      # ids or categories, saved as .partial
 *   npm run eval:langchain -- --limit 2 --trials 1         # the first 2 questions: a smoke test
 *   npm run eval:langchain -- --report                     # re-print the last saved results, no model calls
 *   npm run eval:langchain -- --report --answers           # … with every answer
 *   npm run eval:langchain -- --report --brief             # … without the questions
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
import type { Source } from "../../src/rag/sources.ts";
import { PgVectorStore } from "../../src/retrieval/pg-store.ts";
import { judgeFaithfulness } from "../rag/faithfulness.ts";
import { describeProvider, EVAL_CORPUS, loadDataset, mapLimit, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved } from "../terminal.ts";
import { checkAnswer, mergeQuestionSets, normalizeReport, type Question, type Report, type Row } from "./metrics.ts";
import { printAnswers, printHeader, printReport, printTestData, rowLine } from "./report.ts";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string", default: env.PROVIDER },
    judge: { type: "string", default: env.JUDGE_PROVIDER },
    trials: { type: "string", default: "2" },
    concurrency: { type: "string" },
    sets: { type: "string", default: "golden" },
    only: { type: "string" },
    limit: { type: "string" },
    report: { type: "boolean", default: false },
    answers: { type: "boolean", default: false },
    brief: { type: "boolean", default: false },
    file: { type: "string" },
  },
});

/** The shared question set, read as the RAG and retrieval evals keep it (this eval never edits those files). */
function loadQuestions(sets: string[]): Question[] {
  const golden = sets.includes("golden")
    ? loadDataset("rag-golden.json", z.object({ questions: z.array(z.object({ id: z.string(), category: z.string().optional(), question: z.string(), expectedSources: z.array(z.string()), reference: z.string().optional() })) })).questions
    : [];
  const retrieval = sets.includes("retrieval")
    ? loadDataset("retrieval-queries.json", z.object({ queries: z.array(z.object({ id: z.string(), query: z.string(), kind: z.string(), relevant: z.array(z.string()) })) })).queries
    : [];
  return mergeQuestionSets(golden, retrieval);
}

if (args.report) {
  const file = args.file ?? resultPath("langchain/compare.json");
  const report = normalizeReport(loadSaved(file), loadQuestions(["golden"]));
  printHeader(report);
  printReport(report, file, args.brief ? undefined : () => printTestData(report));
  if (args.answers) printAnswers(report);
  process.exit(0);
}

const sets = args.sets.split(",");
let questions = loadQuestions(sets);
const wanted = args.only?.split(",");
if (wanted) questions = questions.filter((q) => wanted.includes(q.id) || wanted.includes(q.category));
if (args.limit) questions = questions.slice(0, Number(args.limit));
if (!questions.length) throw new Error("no questions match --only / --limit");
const partial = Boolean(args.only || args.limit);

const provider = createProvider(args.provider);
const judge = createJudge(args.judge);
const embedder = createEmbedder();
const store = new PgVectorStore(env.DATABASE_URL);
const reranker = createCrossEncoderReranker();
const K = 5;
const trials = Number(args.trials);
// Local models share one GPU, so answers run one at a time and latencies are not inflated by
// queueing; hosted calls run in parallel (latency then includes some contention for both sides).
const concurrency = Number(args.concurrency ?? (provider.local ? 1 : 4));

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

const implementations = { "hand-written": handWritten, langchain: langChain } as const;
const names = Object.keys(implementations) as (keyof typeof implementations)[];
const meta = {
  version: 2 as const,
  generator: describeProvider(provider),
  judge: describeProvider(judge),
  tracing: process.env.LANGSMITH_TRACING === "true",
  trials,
  concurrency,
  k: K,
  implementations: names,
  questions,
};
printHeader(meta);

// Every (run, question, implementation), interleaved so both implementations meet the same load.
const jobs = Array.from({ length: trials }, (_, t) => questions.flatMap((q) => names.map((name) => ({ trial: t + 1, q, name })))).flat();
const status = createStatus();
let done = 0;
const progress = (detail = "") => status.set(`${done}/${jobs.length} answers${detail ? `  ·  ${detail}` : ""}`);
progress();
const rows = await mapLimit(jobs, concurrency, async ({ trial, q, name }): Promise<Row> => {
  progress(`run ${trial} · ${q.id} · ${name}`);
  const started = performance.now();
  const r = await implementations[name](q.question);
  const latencyMs = performance.now() - started;
  const f = await judgeFaithfulness(judge, q.question, r.answer, r.sources, `eval.langchain/${name}/${q.id}/${trial}/judge`);
  const row: Row = {
    id: q.id,
    implementation: name,
    trial,
    ...checkAnswer(q, r.answer, r.sources, K),
    faithfulness: f.score,
    latencyMs,
    llmCalls: r.llmCalls,
    costUSD: r.costUSD,
    sources: r.sources.map((s) => s.docPath),
    unsupported: f.claims.filter((c) => !c.supported).map((c) => c.claim),
    answer: r.answer,
  };
  done++;
  status.log(rowLine(row, jobs.length, done));
  progress();
  return row;
});
status.stop();
await store.close();

const report: Report = { ...meta, hostedSpendUSD: totalSpend(), rows };
const file = saveResult(`langchain/compare${partial ? ".partial" : ""}.json`, report);
console.log(`\nDone in ${status.elapsed()}  ·  hosted spend including judge $${totalSpend().toFixed(4)}`);
printReport({ ...report, date: new Date().toISOString() }, file, args.brief ? undefined : () => printTestData(report));
if (args.answers) printAnswers(report);
