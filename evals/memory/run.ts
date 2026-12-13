/**
 * Asks the same follow-up questions with no memory, the full history, and summary memory, and
 * compares answer quality (graded against references), latency, tokens and cost.
 *
 *   docker compose up -d
 *   npm run eval:memory -- --provider hosted
 *   npm run eval:memory -- --modes summary   # re-run one mode; the others come from the last run
 *   npm run eval:memory -- --report          # re-print the last saved results, no model calls
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { createJudge, createProvider } from "../../src/llm/provider.ts";
import { ChatService, type MemoryEvent } from "../../src/memory/chat-service.ts";
import { RedisMemoryStore } from "../../src/memory/redis-store.ts";
import { MEMORY_MODES, type MemoryMode } from "../../src/memory/types.ts";
import { describeProvider, loadDataset, median, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved, progressPrefix } from "../terminal.ts";
import { grade } from "./grade.ts";
import { followUpLine, MODE_LABEL, printMemoryHeader, printMemoryReport, type MemoryReport } from "./report.ts";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string", default: env.PROVIDER },
    // High enough that full history is never trimmed, so the comparison shows its real growth.
    "token-limit": { type: "string", default: "16000" },
    window: { type: "string", default: String(env.MEMORY_WINDOW_TURNS) },
    /** Comma-separated subset; results for other modes are kept from the previous run. */
    modes: { type: "string", default: MEMORY_MODES.join(",") },
    judge: { type: "string", default: env.JUDGE_PROVIDER },
    report: { type: "boolean", default: false },
    file: { type: "string" },
  },
});

if (args.report) {
  const file = args.file ?? resultPath(`memory/${args.provider}.json`);
  const report = loadSaved<MemoryReport>(file);
  printMemoryHeader(report, report.results[0]?.answers?.length ?? 0, report.results.map((r) => r.mode));
  printMemoryReport(report, file);
  process.exit(0);
}

const modes = args.modes.split(",") as MemoryMode[];
if (!modes.every((m) => MEMORY_MODES.includes(m))) throw new Error(`--modes must be a subset of ${MEMORY_MODES.join(",")}`);

const Dataset = z.object({
  setup: z.array(z.string()),
  followUps: z.array(z.object({ id: z.string(), question: z.string(), reference: z.string() })),
});
const dataset = loadDataset("memory-conversation.json", Dataset);

const provider = createProvider(args.provider);
const judge = createJudge(args.judge);
const store = await RedisMemoryStore.connect(env.REDIS_URL, 3600);
const limits = { windowTurns: Number(args.window), tokenLimit: Number(args["token-limit"]), summaryTokenLimit: env.SUMMARY_TOKEN_LIMIT };
const userId = `eval-${randomUUID().slice(0, 8)}`;
const status = createStatus();

async function runMode(mode: MemoryMode) {
  const events: MemoryEvent[] = [];
  const service = new ChatService({ store, provider, limits, log: (e) => events.push(e) });
  const sessionId = `${mode}-${randomUUID().slice(0, 8)}`;
  const turn = async (message: string) => {
    const r = await service.reply({ userId, sessionId, message, mode, useFacts: false });
    // Let background summarization finish, as it would while a person reads and types.
    await service.whenIdle(userId, sessionId);
    return r;
  };

  const label = MODE_LABEL[mode]!;
  status.log(`${label}`);
  for (const [i, message] of dataset.setup.entries()) {
    status.set(`  replaying setup turn ${i + 1}/${dataset.setup.length}…`);
    await turn(message);
  }
  const setupCost = events.reduce((n, e) => n + ("costUSD" in e ? e.costUSD : 0), 0);
  const followUpStart = events.length;

  const answers = [];
  for (const [i, q] of dataset.followUps.entries()) {
    const prefix = "  " + progressPrefix(i + 1, dataset.followUps.length, q.id, 22);
    status.set(`${prefix}answering…`);
    const r = await turn(q.question);
    status.set(`${prefix}grading…`);
    const g = await grade(judge, q.question, q.reference, r.reply, `eval.memory/${mode}/${q.id}/grade`);
    answers.push({ id: q.id, question: q.question, reply: r.reply, score: g.score, reasoning: g.reasoning, latencyMs: r.latencyMs, usage: r.usage, context: r.context });
    status.log(followUpLine(prefix, g.score, r.usage.promptTokens, r.usage.completionTokens, r.latencyMs));
  }
  status.clear();
  console.log();

  const followUpEvents = events.slice(followUpStart);
  const overhead = followUpEvents.filter((e) => e.event === "memory.summary") as Extract<MemoryEvent, { event: "memory.summary" }>[];
  const errors = events.filter((e) => e.event === "memory.error");
  const finalSession = await store.loadSession(userId, sessionId);
  await store.deleteSession(userId, sessionId);

  return {
    mode,
    summary: {
      score: answers.reduce((n, a) => n + a.score, 0),
      maxScore: answers.length * 2,
      fullyCorrect: answers.filter((a) => a.score === 2).length,
      medianLatencyMs: Math.round(median(answers.map((a) => a.latencyMs))),
      tokensIn: answers.reduce((n, a) => n + a.usage.promptTokens, 0),
      tokensOut: answers.reduce((n, a) => n + a.usage.completionTokens, 0),
      lastPromptTokens: answers.at(-1)!.usage.promptTokens,
      answerCostUSD: answers.reduce((n, a) => n + a.usage.costUSD, 0),
      memoryCostUSD: overhead.reduce((n, e) => n + e.costUSD, 0),
      memoryCalls: overhead.reduce((n, e) => n + e.calls, 0),
      setupCostUSD: setupCost,
      errors: errors.length,
    },
    finalSummary: finalSession.summary,
    answers,
  };
}

printMemoryHeader({ provider: describeProvider(provider), judge: describeProvider(judge), limits }, dataset.followUps.length, modes);
const resultFile = resultPath(`memory/${provider.name}.json`);
type ModeResult = Awaited<ReturnType<typeof runMode>>;
const previous: ModeResult[] = existsSync(resultFile) ? loadSaved<{ results: ModeResult[] }>(resultFile).results : [];
const fresh: ModeResult[] = [];
for (const mode of modes) fresh.push(await runMode(mode));
await store.close();
const results = MEMORY_MODES.flatMap((m) => fresh.find((r) => r.mode === m) ?? previous.find((r) => r.mode === m) ?? []);

const file = saveResult(`memory/${provider.name}.json`, { provider: describeProvider(provider), judge: describeProvider(judge), limits, results });
status.stop();
const kept = results.filter((r) => !modes.includes(r.mode)).map((r) => MODE_LABEL[r.mode]);
console.log(`Done in ${status.elapsed()}  ·  hosted spend including judge $${totalSpend().toFixed(4)}${kept.length ? `  ·  ${kept.join(", ")} kept from the previous run` : ""}`);
printMemoryReport({ provider: describeProvider(provider), judge: describeProvider(judge), limits, results, date: new Date().toISOString() }, file);
