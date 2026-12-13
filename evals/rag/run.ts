/**
 * RAG evaluation on the golden set and the follow-up conversations, for several retrieval
 * configurations, with answers through the real chat pipeline:
 *   - retrieval: hit rate, recall, MRR and nDCG at the configuration's k, against labelled pages
 *   - answers: a judge grades correctness against reference key points and checks faithfulness
 *     claim by claim against the retrieved sources; code checks citations (every [n] points to a
 *     retrieved source, cited pages are expected pages) and refusals (declines exactly the
 *     questions the docs do not cover)
 *   - follow-ups: retrieval for the last question of multi-turn conversations (pronouns,
 *     clarifications, changes of topic), where earlier turns' top chunks stand in for the sources
 *     their answers cited
 * Answers are repeated (--repeats) and every number gets a 95% bootstrap interval over questions;
 * configurations are compared question by question (paired), so the report says which
 * differences are larger than the noise.
 *
 *   npm run eval:rag                                   # all variants, 3 answers per question, judge
 *   npm run eval:rag -- --provider hosted --judge hosted
 *   npm run eval:rag -- --no-answers                   # retrieval only: no generator, no judge
 *   npm run eval:rag -- --no-answers --check-labels    # … and a judge on retrieved, unlabelled pages
 *   npm run eval:rag -- --limit 2 --repeats 1 --variants rerank   # smoke run, saved as .partial
 *   npm run eval:rag -- --report                       # re-print the last saved results, no model calls
 *   npm run eval:rag -- --report --answers             # … with every answer and its citations
 *   npm run eval:rag -- --report --file evals/results/k8s/rag/hosted.json
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { createEmbedder } from "../../src/embeddings/embedder.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { createJudge, createProvider } from "../../src/llm/provider.ts";
import { ChatService } from "../../src/memory/chat-service.ts";
import { RedisMemoryStore } from "../../src/memory/redis-store.ts";
import type { Turn } from "../../src/memory/types.ts";
import { questionWithSources, ragSystemPrompt } from "../../src/rag/prompt.ts";
import { createCrossEncoderReranker } from "../../src/rag/reranker.ts";
import { createRetriever, type Retrieval, type RetrievalOptions } from "../../src/rag/retriever.ts";
import { toSources } from "../../src/rag/sources.ts";
import { PgVectorStore } from "../../src/retrieval/pg-store.ts";
import { describeProvider, EVAL_CORPUS, loadDataset, mapLimit, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved, paint, progressPrefix } from "../terminal.ts";
import { checkAnswer } from "./checks.ts";
import { judgeCorrectness } from "./correctness.ts";
import { judgeFaithfulness } from "./faithfulness.ts";
import { judgePage, type LabelCheck } from "./labels.ts";
import { answerLine, printAnswers, printLabelCheck, printRagHeader, printReport, printTestData, variantLine } from "./report.ts";
import { RESULT_VERSION, retrievalScores, summarizeFollowUps, summarizeVariant, upgradeReport, type AnswerRun, type FollowUpQuestion, type FollowUpRow, type FullReport, type GoldenQuestion, type RagReport, type RagRow, type VariantResult } from "./results.ts";

/** Each variant changes one thing from the one it is compared with (see COMPARISONS in report.ts). */
export const VARIANTS: Record<string, RetrievalOptions> = {
  baseline: { k: 5, mode: "hybrid", rerank: false, context: false, candidates: 20 },
  rerank: { k: 5, mode: "hybrid", rerank: true, context: false, candidates: 20 },
  "rerank+context": { k: 5, mode: "hybrid", rerank: true, context: true, candidates: 20 },
  k3: { k: 3, mode: "hybrid", rerank: true, context: true, candidates: 20 },
  k10: { k: 10, mode: "hybrid", rerank: true, context: true, candidates: 20 },
};

const { values: args } = parseArgs({
  options: {
    variants: { type: "string", default: Object.keys(VARIANTS).join(",") },
    provider: { type: "string", default: env.PROVIDER },
    judge: { type: "string", default: env.JUDGE_PROVIDER },
    collection: { type: "string", default: EVAL_CORPUS.collection },
    repeats: { type: "string", default: "3" },
    concurrency: { type: "string", default: "4" },
    "no-answers": { type: "boolean", default: false },
    "check-labels": { type: "boolean", default: false },
    only: { type: "string" },
    limit: { type: "string" },
    report: { type: "boolean", default: false },
    answers: { type: "boolean", default: false },
    brief: { type: "boolean", default: false },
    file: { type: "string" },
  },
});

const Golden = z.object({
  corpus: z.string(),
  questions: z.array(
    z
      .object({ id: z.string(), category: z.enum(["paraphrase", "identifier", "concept", "unanswerable"]), question: z.string(), expectedSources: z.array(z.string()), reference: z.string() })
      .refine((q) => (q.category === "unanswerable") === (q.expectedSources.length === 0), { message: "only unanswerable questions have no expected sources" }),
  ),
});
const FollowUps = z.object({
  questions: z.array(z.object({ id: z.string(), kind: z.enum(["follow-up", "clarification", "topic-switch"]), history: z.array(z.string()).min(1), question: z.string(), expectedSources: z.array(z.string()).min(1) })),
});
const golden = loadDataset("rag-golden.json", Golden);
const followUpSet = loadDataset("rag-followups.json", FollowUps).questions;
const labelFile = resultPath("rag/label-check.json");

/** The Kubernetes datasets, for --report on the results measured with them (no categories; all answerable). */
function earlierDatasets(corpus: string): { golden: GoldenQuestion[]; followUps: FollowUpQuestion[] } {
  const Loose = z.object({ corpus: z.string(), questions: z.array(z.object({ id: z.string(), question: z.string(), kind: z.string().optional(), history: z.array(z.string()).optional(), expectedSources: z.array(z.string()) })) });
  try {
    const g = loadDataset("k8s/rag-golden.json", Loose);
    if (g.corpus !== corpus) return { golden: [], followUps: [] };
    const f = loadDataset("k8s/rag-followups.json", Loose);
    return {
      golden: g.questions.map((q) => ({ id: q.id, question: q.question, category: "uncategorised", expectedSources: q.expectedSources })),
      followUps: f.questions.map((q) => ({ id: q.id, kind: q.kind ?? "follow-up", history: q.history ?? [], question: q.question, expectedSources: q.expectedSources })),
    };
  } catch {
    return { golden: [], followUps: [] };
  }
}

if (args.report) {
  const file = args.file ?? resultPath(`rag/${args["no-answers"] ? "retrieval-only" : args.provider}.json`);
  const saved = loadSaved<RagReport>(file);
  const datasets = saved.corpus === golden.corpus ? { golden: golden.questions, followUps: followUpSet } : earlierDatasets(saved.corpus);
  const report = upgradeReport(saved, datasets.golden, datasets.followUps);
  printRagHeader(report);
  if (!args.brief) printTestData(report);
  printReport(report, file);
  if (args.answers) printAnswers(report);
  if (existsSync(labelFile) && !args.file) printLabelCheck(loadSaved<LabelCheck>(labelFile), report, labelFile);
  process.exit(0);
}

const variantNames = args.variants.split(",");
if (!variantNames.every((v) => v in VARIANTS)) throw new Error(`--variants must be a subset of ${Object.keys(VARIANTS).join(",")}`);
const pick = <T extends { id: string }>(xs: T[]) => {
  const chosen = args.only ? xs.filter((q) => args.only!.split(",").includes(q.id)) : xs;
  return args.limit ? chosen.slice(0, Number(args.limit)) : chosen;
};
const questions = pick(golden.questions);
const followUps = pick(followUpSet);
const partial = Boolean(args.only || args.limit || args.variants !== Object.keys(VARIANTS).join(","));
const answering = !args["no-answers"];
const repeats = answering ? Number(args.repeats) : 0;

const provider = createProvider(args.provider);
const judge = createJudge(args.judge);
const store = new PgVectorStore(env.DATABASE_URL);
const retrieve = createRetriever({ embedder: createEmbedder(), store, collection: args.collection, reranker: createCrossEncoderReranker() });
const memory = answering ? await RedisMemoryStore.connect(env.REDIS_URL, 3600) : null;
const userId = `eval-rag-${randomUUID().slice(0, 8)}`;

const meta = {
  version: RESULT_VERSION as typeof RESULT_VERSION,
  corpus: golden.corpus,
  collection: args.collection,
  backend: "pgvector",
  generator: answering ? describeProvider(provider) : "none",
  judge: answering ? describeProvider(judge) : "none",
  repeats,
  questions,
  followUpQuestions: followUps,
};
printRagHeader({ ...meta, results: variantNames.map((variant) => ({ variant, options: VARIANTS[variant]!, rows: [] })) });
if (!args.brief) printTestData(meta);
const status = createStatus();

// ── retrieval, every variant ──
/** The chunks each variant retrieved per question, kept for answering and the label check. */
const retrieved = new Map<string, Retrieval>();
/** The first chunk text seen for each (question, page), for the label check. */
const excerpts = new Map<string, { title: string; text: string }>();
const remember = (id: string, r: Retrieval) => {
  for (const h of r.hits) if (!excerpts.has(`${id} ${h.docPath}`)) excerpts.set(`${id} ${h.docPath}`, { title: h.title, text: h.text });
};

/**
 * With reranking, the top k is a prefix of the top 10 for the same candidates (the pool does not
 * depend on k), so variants that differ only in k share one search and one reranking pass, cut to
 * their own k. Without reranking the search itself takes k, so it runs per variant.
 */
const cache = new Map<string, Promise<Retrieval>>();
function retrieveOnce(question: string, history: Turn[], options: RetrievalOptions): Promise<Retrieval> {
  if (!options.rerank) return retrieve(question, history, options);
  const { k: _, ...rest } = options;
  const same = variantNames.map((n) => VARIANTS[n]!).filter((o) => JSON.stringify({ ...o, k: 0 }) === JSON.stringify({ ...options, k: 0 }));
  const k = Math.max(...same.map((o) => o.k));
  const key = JSON.stringify([question, history.map((t) => [t.role, t.content, t.sources?.map((s) => s.id)]), rest]);
  if (!cache.has(key)) cache.set(key, retrieve(question, history, { ...options, k }));
  return cache.get(key)!.then((r) => ({ ...r, hits: r.hits.slice(0, options.k) }));
}

const results: VariantResult[] = [];
for (const [v, name] of variantNames.entries()) {
  const options = VARIANTS[name]!;
  const rows: RagRow[] = [];
  for (const [i, q] of questions.entries()) {
    status.set(`${progressPrefix(v + 1, variantNames.length, name, 15)}retrieving ${q.id} (${i + 1}/${questions.length})…`);
    const r = await retrieveOnce(q.question, [], options);
    retrieved.set(`${name}|${q.id}`, r);
    remember(q.id, r);
    const docs = r.hits.map((h) => h.docPath);
    rows.push({ id: q.id, ...retrievalScores(docs, q.expectedSources, options.k), retrievalMs: r.timings.searchMs + r.timings.rerankMs, queries: r.queries, retrieved: docs });
  }
  const followUpRows: FollowUpRow[] = [];
  for (const [i, q] of followUps.entries()) {
    status.set(`${progressPrefix(v + 1, variantNames.length, name, 15)}follow-up conversation ${q.id} (${i + 1}/${followUps.length})…`);
    // Replay the earlier turns, remembering each one's top chunks as the sources its answer cited.
    const history: Turn[] = [];
    for (const earlier of q.history) {
      const r = await retrieveOnce(earlier, history, options);
      history.push({ role: "user", content: earlier, at: "" }, { role: "assistant", content: "", at: "", sources: r.hits.slice(0, 2).map(({ score: _, ...s }) => s) });
    }
    const r = await retrieveOnce(q.question, history, options);
    remember(q.id, r);
    const docs = r.hits.map((h) => h.docPath);
    const s = retrievalScores(docs, q.expectedSources, options.k);
    followUpRows.push({ id: q.id, kind: q.kind, hit: s.hit, recall: s.recall, rr: s.rr, queries: r.queries, retrieved: docs });
  }
  const result: VariantResult = { variant: name, options, rows, followUps: { rows: followUpRows } };
  results.push(result);
  status.log(variantLine(result, questions));
}

// ── answers ──
if (memory) {
  const jobs = variantNames.flatMap((variant) => questions.flatMap((q) => Array.from({ length: repeats }, (_, r) => ({ variant, q, repeat: r + 1 }))));
  // Variants that retrieve the same chunks for a question (rerank+context has no conversation to
  // use on a golden question) share one answer per repeat instead of generating it again.
  const shared = new Map<string, { owner: string; run: Promise<AnswerRun> }>();
  let done = 0;
  status.set(`answers 0/${jobs.length}…`);
  await mapLimit(jobs, Number(args.concurrency), async ({ variant, q, repeat }) => {
    const r = retrieved.get(`${variant}|${q.id}`)!;
    const key = `${q.id}|${repeat}|${r.hits.map((h) => h.id).join(",")}`;
    let entry = shared.get(key);
    if (!entry) shared.set(key, (entry = { owner: variant, run: answer(variant, q, repeat, r) }));
    const run = entry.owner === variant ? await entry.run : { ...(await entry.run), reusedFrom: entry.owner };
    const row = results.find((x) => x.variant === variant)!.rows.find((x) => x.id === q.id)!;
    (row.answers ??= []).push(run);
    row.answers.sort((a, b) => a.repeat - b.repeat);
    done++;
    status.log(answerLine(done, jobs.length, variant, q, run, repeats));
    status.set(`answers ${done}/${jobs.length}…`);
  });
}

/** One answer through the chat pipeline with this variant's sources, then both judges. */
async function answer(variant: string, q: (typeof questions)[number], repeat: number, r: Retrieval): Promise<AnswerRun> {
  const sources = toSources(r.hits, EVAL_CORPUS.baseUrl);
  const service = new ChatService({
    store: memory!,
    provider,
    limits: { windowTurns: env.MEMORY_WINDOW_TURNS, tokenLimit: env.CONTEXT_TOKEN_LIMIT, summaryTokenLimit: env.SUMMARY_TOKEN_LIMIT },
    knowledge: { retrieve: async () => ({ sources, queries: r.queries, costUSD: r.costUSD }), render: questionWithSources },
    systemPrompt: ragSystemPrompt(EVAL_CORPUS.topic),
  });
  const sessionId = `${variant}-${q.id}-${repeat}-${randomUUID().slice(0, 6)}`;
  const tag = `eval.rag/${variant}/${q.id}/${repeat}`;
  let turn;
  try {
    turn = await service.reply({ userId, sessionId, message: q.question, mode: "none", useFacts: false });
  } catch (e) {
    const c = checkAnswer("", [], q.expectedSources);
    const { cited, invalid, refused, ...checks } = c;
    return { repeat, answer: "", cited, invalidCitations: invalid.length, refused, checks, faithfulness: null, unsupported: [], correctness: null, error: (e as Error).message };
  } finally {
    await memory!.deleteSession(userId, sessionId);
  }
  // Checks use the sources that reached the prompt, numbered as the model saw them.
  const { cited, invalid, refused, ...checks } = checkAnswer(turn.reply, turn.sources.map((s) => s.docPath), q.expectedSources);
  const run: AnswerRun = {
    repeat,
    answer: turn.reply,
    cited,
    invalidCitations: invalid.length,
    refused,
    checks,
    faithfulness: null,
    unsupported: [],
    correctness: null,
    answerCostUSD: turn.usage.costUSD,
    answerTokensIn: turn.usage.promptTokens,
    answerTokensOut: turn.usage.completionTokens,
    answerMs: Math.round(turn.latencyMs),
    judgeCostUSD: 0,
  };
  const [f, c] = await Promise.allSettled([
    judgeFaithfulness(judge, q.question, turn.reply, turn.sources, `${tag}/faithfulness`),
    judgeCorrectness(judge, q.question, q.reference, turn.reply, `${tag}/correctness`),
  ]);
  if (f.status === "fulfilled") Object.assign(run, { faithfulness: f.value.score, unsupported: f.value.claims.filter((x) => !x.supported).map((x) => x.claim), judgeCostUSD: run.judgeCostUSD! + f.value.costUSD });
  if (c.status === "fulfilled") Object.assign(run, { correctness: c.value.score, correctnessReason: c.value.reasoning, judgeDeclined: c.value.declined, judgeCostUSD: run.judgeCostUSD! + c.value.costUSD });
  const failed = [f, c].filter((x) => x.status === "rejected").map((x) => String((x as PromiseRejectedResult).reason?.message ?? x));
  if (failed.length) run.judgeError = failed.join("; ");
  return run;
}

status.stop();
await store.close();
await memory?.close();

for (const r of results) {
  r.summary = summarizeVariant(r, questions);
  r.followUps!.summary = summarizeFollowUps(r.followUps!.rows);
}
const report: FullReport = { ...meta, hostedSpendUSD: totalSpend(), results };
const name = answering ? provider.name : "retrieval-only";
const file = saveResult(`rag/${name}${partial ? ".partial" : ""}.json`, report);
console.log(`\nDone in ${status.elapsed()}  ·  hosted spend $${totalSpend().toFixed(4)}`);
printReport({ ...report, date: new Date().toISOString() }, file);
if (args.answers) printAnswers(report);

// ── label check ──
if (args["check-labels"]) {
  // Every retrieved page that is not labelled as expected, pooled over the variants, goes to a judge.
  const items = [
    ...questions.filter((q) => q.expectedSources.length).map((q) => ({ id: q.id, question: q.question, history: [] as string[], expected: q.expectedSources })),
    ...followUps.map((q) => ({ id: q.id, question: q.question, history: q.history, expected: q.expectedSources })),
  ].flatMap((q) => {
    const docs = new Set(results.flatMap((r) => [...r.rows, ...(r.followUps?.rows ?? [])].find((x) => x.id === q.id)?.retrieved ?? []));
    return [...docs].filter((d) => !q.expected.includes(d)).map((doc) => ({ q, doc }));
  });
  const progress = createStatus();
  let checked = 0;
  const verdicts = await mapLimit(items, judge.local ? Number(args.concurrency) : 8, async ({ q, doc }) => {
    progress.set(`Checking labels: ${++checked}/${items.length} retrieved pages that are not labelled…`);
    const excerpt = excerpts.get(`${q.id} ${doc}`) ?? { title: doc, text: "" };
    return { question: q.id, doc, ...(await judgePage(judge, { question: q.question, history: q.history, doc, title: excerpt.title, excerpt: excerpt.text }, `eval.rag/labels/${q.id}`)) };
  });
  progress.stop();
  const errors = verdicts.filter((v) => v.verdict === "error");
  const check: LabelCheck = {
    judge: describeProvider(judge),
    checked: verdicts.length - errors.length,
    failed: errors.length,
    ...(errors.length && { failedReason: [...new Set(errors.map((v) => v.reason))].join("; ") }),
    verdicts: verdicts.filter((v): v is LabelCheck["verdicts"][number] => v.verdict === "relevant" || v.verdict === "partly"),
    hostedSpendUSD: totalSpend(),
  };
  const saved = saveResult(`rag/label-check${partial ? ".partial" : ""}.json`, check);
  printLabelCheck(check, report, saved);
}
