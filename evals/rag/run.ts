/**
 * RAG evaluation on the golden set, in one command, for the baseline and each retrieval
 * improvement; every variant adds one improvement to the previous one.
 *   - retrieval: hit rate@k (any expected source in the top k), recall@k, MRR
 *   - answers: claim-level faithfulness to the retrieved sources, citation validity, and whether
 *     the answer cites an expected source
 *   - follow-ups: retrieval for the second question of two-turn conversations, where the first
 *     turn's top chunks stand in for the sources its answer cited
 * Answers go through the real chat pipeline, with each variant's retrieval result as its knowledge,
 * so the eval measures what POST /chat would return.
 *
 *   npm run eval:rag                       # all variants, with answers and the judge
 *   npm run eval:rag -- --no-answers       # retrieval metrics only
 *   npm run eval:rag -- --report           # re-print the last saved results, no model calls
 *   npm run eval:rag -- --report --file evals/results/k8s/rag/hosted.json
 */
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { createEmbedder } from "../../src/embeddings/embedder.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { createJudge, createProvider } from "../../src/llm/provider.ts";
import { ChatService } from "../../src/memory/chat-service.ts";
import { RedisMemoryStore } from "../../src/memory/redis-store.ts";
import { questionWithSources, ragSystemPrompt } from "../../src/rag/prompt.ts";
import { createCrossEncoderReranker } from "../../src/rag/reranker.ts";
import type { Turn } from "../../src/memory/types.ts";
import { createRetriever, type Retrieve, type RetrievalOptions } from "../../src/rag/retriever.ts";
import { toSources } from "../../src/rag/sources.ts";
import { PgVectorStore } from "../../src/retrieval/pg-store.ts";
import { describeProvider, EVAL_CORPUS, loadDataset, median, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved, paint, progressPrefix } from "../terminal.ts";
import { recallAtK, reciprocalRank } from "../retrieval/metrics.ts";
import { judgeFaithfulness } from "./faithfulness.ts";
import { printQuestionRow, printRagHeader, printReport, type FollowUpRow, type RagReport, type RagRow } from "./report.ts";

const VARIANTS: Record<string, RetrievalOptions> = {
  baseline: { k: 5, mode: "hybrid", rerank: false, context: false, candidates: 20 },
  rerank: { k: 5, mode: "hybrid", rerank: true, context: false, candidates: 20 },
  "rerank+context": { k: 5, mode: "hybrid", rerank: true, context: true, candidates: 20 },
};

const { values: args } = parseArgs({
  options: {
    variants: { type: "string", default: Object.keys(VARIANTS).join(",") },
    provider: { type: "string", default: env.PROVIDER },
    collection: { type: "string", default: EVAL_CORPUS.collection },
    "no-answers": { type: "boolean", default: false },
    only: { type: "string" },
    report: { type: "boolean", default: false },
    file: { type: "string" },
  },
});

if (args.report) {
  const file = args.file ?? resultPath(`rag/${args["no-answers"] ? "retrieval-only" : args.provider}.json`);
  const report = loadSaved<RagReport>(file);
  const first = report.results[0];
  printRagHeader(report, report.results.map((r) => r.variant), first?.options.k ?? 5, {
    questions: first?.rows.length ?? 0,
    followUps: first?.followUps?.rows.length ?? 0,
    answers: Boolean(first && first.summary.faithfulness !== undefined),
  });
  printReport(report, file);
  process.exit(0);
}
const variantNames = args.variants.split(",");
if (!variantNames.every((v) => v in VARIANTS)) throw new Error(`--variants must be a subset of ${Object.keys(VARIANTS).join(",")}`);

const Golden = z.object({ corpus: z.string(), questions: z.array(z.object({ id: z.string(), question: z.string(), expectedSources: z.array(z.string()).min(1) })) });
const golden = loadDataset("rag-golden.json", Golden);
const questions = args.only ? golden.questions.filter((q) => args.only!.split(",").includes(q.id)) : golden.questions;
const FollowUps = z.object({ questions: z.array(z.object({ id: z.string(), kind: z.enum(["follow-up", "topic-switch"]), history: z.array(z.string()).min(1), question: z.string(), expectedSources: z.array(z.string()).min(1) })) });
const followUps = loadDataset("rag-followups.json", FollowUps).questions.filter((q) => !args.only || args.only.split(",").includes(q.id));

const provider = createProvider(args.provider);
const judge = createJudge();
const store = new PgVectorStore(env.DATABASE_URL);
const retrieve = createRetriever({ embedder: createEmbedder(), store, collection: args.collection, reranker: createCrossEncoderReranker() });
const memory = args["no-answers"] ? null : await RedisMemoryStore.connect(env.REDIS_URL, 3600);
const userId = `eval-rag-${randomUUID().slice(0, 8)}`;
const mean = (xs: number[]) => (xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(3) : null);
const BACKEND = "pgvector";

const meta = { corpus: golden.corpus, collection: args.collection, backend: BACKEND, generator: describeProvider(provider), judge: describeProvider(judge) };
printRagHeader(meta, variantNames, VARIANTS[variantNames[0]!]!.k, { questions: questions.length, followUps: followUps.length, answers: !args["no-answers"] });
const status = createStatus();

const results = [];
for (const name of variantNames) {
  const options = VARIANTS[name]!;
  console.log(paint("bold", name) + paint("dim", `  ${describeOptions(options)}`));
  const rows: RagRow[] = [];
  for (const [i, q] of questions.entries()) {
    const prefix = `${progressPrefix(i + 1, questions.length, q.id, 6)}${name} · `;
    status.set(`${prefix}retrieving…`);
    const r = await retrieve(q.question, [], options);
    const docs = r.hits.map((h) => h.docPath);
    const row: RagRow = {
      id: q.id,
      hit: q.expectedSources.some((s) => docs.includes(s)) ? 1 : 0,
      recall: recallAtK(docs, q.expectedSources, options.k),
      rr: reciprocalRank(docs, q.expectedSources),
      retrievalMs: r.timings.searchMs + r.timings.rerankMs,
      queries: r.queries,
      retrieved: docs,
    };

    if (memory) {
      const sources = toSources(r.hits, EVAL_CORPUS.baseUrl);
      const service = new ChatService({
        store: memory,
        provider,
        limits: { windowTurns: env.MEMORY_WINDOW_TURNS, tokenLimit: env.CONTEXT_TOKEN_LIMIT, summaryTokenLimit: env.SUMMARY_TOKEN_LIMIT },
        knowledge: { retrieve: async () => ({ sources, queries: r.queries, costUSD: r.costUSD }), render: questionWithSources },
        systemPrompt: ragSystemPrompt(EVAL_CORPUS.topic),
      });
      const sessionId = `${name}-${q.id}`;
      status.set(`${prefix}answering…`);
      const turn = await service.reply({ userId, sessionId, message: q.question, mode: "none", useFacts: false });
      await memory.deleteSession(userId, sessionId);
      status.set(`${prefix}judging faithfulness…`);
      const f = await judgeFaithfulness(judge, q.question, turn.reply, turn.sources, `eval.rag/${name}/${q.id}/judge`);
      Object.assign(row, {
        faithfulness: f.score,
        unsupported: f.claims.filter((c) => !c.supported).map((c) => c.claim),
        citedExpected: turn.citations.cited.some((s) => q.expectedSources.includes(s.docPath)) ? 1 : 0,
        invalidCitations: turn.citations.invalid.length,
        answer: turn.reply,
        answerCostUSD: turn.usage.costUSD,
        answerTokensIn: turn.usage.promptTokens,
        answerTokensOut: turn.usage.completionTokens,
        answerMs: Math.round(turn.latencyMs),
        judgeCostUSD: f.costUSD,
      });
    }
    rows.push(row);
    status.clear();
    printQuestionRow(i + 1, questions.length, row);
  }

  const num = (k: keyof RagRow) => rows.map((r) => r[k]).filter((v): v is number => typeof v === "number");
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
      answerTokensIn: num("answerTokensIn").reduce((a, b) => a + b, 0),
      answerTokensOut: num("answerTokensOut").reduce((a, b) => a + b, 0),
      medianAnswerMs: Math.round(median(num("answerMs"))),
      judgeCostUSD: +num("judgeCostUSD").reduce((a, b) => a + b, 0).toFixed(5),
    }),
  };
  const followUpRows = await runFollowUps(retrieve, options, name);
  const byKind = (kind: string) => mean(followUpRows.filter((r) => r.kind === kind).map((r) => r.hit));
  const followUpSummary = { hitRate: mean(followUpRows.map((r) => r.hit)), followUpHitRate: byKind("follow-up"), topicSwitchHitRate: byKind("topic-switch"), mrr: mean(followUpRows.map((r) => r.rr)) };
  results.push({ variant: name, options, summary, rows, followUps: { summary: followUpSummary, rows: followUpRows } });
  const misses = followUpRows.filter((r) => !r.hit).map((r) => r.id);
  console.log(paint("dim", `  follow-ups: ${followUpRows.length - misses.length}/${followUpRows.length} found an expected source${misses.length ? ` (missed ${misses.join(", ")})` : ""}`) + "\n");
}
status.stop();

function describeOptions(o: RetrievalOptions) {
  return [`${o.mode} search`, o.rerank ? `cross-encoder rerank ${o.candidates} → ${o.k}` : `top ${o.k}`, o.context ? "conversation context" : ""].filter(Boolean).join(", ");
}

/** Replays each conversation's first turn, remembering its top chunks as the answer's sources, then scores retrieval for the second. */
async function runFollowUps(retrieve: Retrieve, options: RetrievalOptions, variant: string) {
  const rows: (FollowUpRow & { queries: string[]; retrieved: string[] })[] = [];
  for (const [i, q] of followUps.entries()) {
    status.set(`${progressPrefix(i + 1, followUps.length, q.id, 6)}${variant} · follow-up conversation…`);
    const history: Turn[] = [];
    for (const earlier of q.history) {
      const r = await retrieve(earlier, history, options);
      history.push({ role: "user", content: earlier, at: "" }, { role: "assistant", content: "", at: "", sources: r.hits.slice(0, 2).map(({ score: _, ...s }) => s) });
    }
    const r = await retrieve(q.question, history, options);
    const docs = r.hits.map((h) => h.docPath);
    const row = { id: q.id, kind: q.kind, hit: q.expectedSources.some((s) => docs.includes(s)) ? 1 : 0, rr: reciprocalRank(docs, q.expectedSources), queries: r.queries, retrieved: docs };
    rows.push(row);
  }
  return rows;
}
await store.close();
await memory?.close();

const file = saveResult(`rag/${args["no-answers"] ? "retrieval-only" : provider.name}${args.only ? ".partial" : ""}.json`, { ...meta, results });
console.log(`Done in ${status.elapsed()}  ·  hosted spend $${totalSpend().toFixed(4)}`);
printReport({ ...meta, date: new Date().toISOString(), results }, file);
