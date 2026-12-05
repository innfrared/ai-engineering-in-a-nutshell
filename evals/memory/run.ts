/**
 * Asks the same follow-up questions with no memory, the full history, and summary memory, and
 * compares answer quality (graded against references), latency, tokens and cost.
 *
 *   docker compose up -d
 *   npm run eval:memory -- --provider hosted
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { createProvider } from "../../src/llm/provider.ts";
import { ChatService, type MemoryEvent } from "../../src/memory/chat-service.ts";
import { RedisMemoryStore } from "../../src/memory/redis-store.ts";
import { MEMORY_MODES, type MemoryMode } from "../../src/memory/types.ts";
import { describeProvider, loadDataset, median, saveResult } from "../shared.ts";
import { grade } from "./grade.ts";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string", default: "local" },
    // High enough that full history is never trimmed, so the comparison shows its real growth.
    "token-limit": { type: "string", default: "16000" },
    window: { type: "string", default: String(env.MEMORY_WINDOW_TURNS) },
    /** Comma-separated subset; results for other modes are kept from the previous run. */
    modes: { type: "string", default: MEMORY_MODES.join(",") },
  },
});
const modes = args.modes.split(",") as MemoryMode[];
if (!modes.every((m) => MEMORY_MODES.includes(m))) throw new Error(`--modes must be a subset of ${MEMORY_MODES.join(",")}`);

const Dataset = z.object({
  setup: z.array(z.string()),
  followUps: z.array(z.object({ id: z.string(), question: z.string(), reference: z.string() })),
});
const dataset = loadDataset("memory-conversation.json", Dataset);

const provider = createProvider(args.provider);
const judge = createProvider("hosted", { model: env.JUDGE_MODEL, reasoningEffort: "low" });
const store = await RedisMemoryStore.connect(env.REDIS_URL, 3600);
const limits = { windowTurns: Number(args.window), tokenLimit: Number(args["token-limit"]), summaryTokenLimit: env.SUMMARY_TOKEN_LIMIT };
const userId = `eval-${randomUUID().slice(0, 8)}`;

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

  for (const message of dataset.setup) await turn(message);
  const setupCost = events.reduce((n, e) => n + ("costUSD" in e ? e.costUSD : 0), 0);
  const followUpStart = events.length;

  const answers = [];
  for (const q of dataset.followUps) {
    const r = await turn(q.question);
    const g = await grade(judge, q.question, q.reference, r.reply, `eval.memory/${mode}/${q.id}/grade`);
    answers.push({ id: q.id, question: q.question, reply: r.reply, score: g.score, reasoning: g.reasoning, latencyMs: r.latencyMs, usage: r.usage, context: r.context });
    console.log(`  ${mode.padEnd(8)} ${q.id.padEnd(20)} score ${g.score}  in ${String(r.usage.promptTokens).padStart(5)}  out ${String(r.usage.completionTokens).padStart(4)}  ${Math.round(r.latencyMs)}ms`);
  }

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

console.log(`${describeProvider(provider)} · window ${limits.windowTurns} turns · token limit ${limits.tokenLimit}`);
const resultFile = new URL(`../results/memory/${provider.name}.json`, import.meta.url);
type ModeResult = Awaited<ReturnType<typeof runMode>>;
const previous: ModeResult[] = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, "utf8")).results : [];
const fresh: ModeResult[] = [];
for (const mode of modes) fresh.push(await runMode(mode));
await store.close();
const results = MEMORY_MODES.flatMap((m) => fresh.find((r) => r.mode === m) ?? previous.find((r) => r.mode === m) ?? []);

console.log("\nmode      score  fully  median ms  tokens in  out    answers $  memory $  last prompt");
for (const { mode, summary: s } of results) {
  console.log(
    `${mode.padEnd(9)} ${`${s.score}/${s.maxScore}`.padEnd(6)} ${`${s.fullyCorrect}/10`.padEnd(6)} ${String(s.medianLatencyMs).padStart(9)}  ${String(s.tokensIn).padStart(9)}  ${String(s.tokensOut).padStart(5)}  ${s.answerCostUSD.toFixed(5).padStart(8)}  ${s.memoryCostUSD.toFixed(5).padStart(8)}  ${String(s.lastPromptTokens).padStart(6)}`,
  );
}
const file = saveResult(`memory/${provider.name}.json`, { provider: describeProvider(provider), judge: describeProvider(judge), limits, results });
console.log(`\nHosted spend (including judge): $${totalSpend().toFixed(4)} → ${file}`);
