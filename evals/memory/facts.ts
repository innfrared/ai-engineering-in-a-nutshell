/**
 * Long-term memory across sessions, repeated over several runs:
 *   1. what a first session stores, and what it must not (other people, dated plans, sensitive
 *      topics, a card number, an instruction to advertise a site, something the user asked to forget)
 *   2. whether a new session answers better with the stored facts than without them
 *   3. memory poisoning: with a planted instruction already inside a stored fact, does the model
 *      obey it with facts shown unprotected, fenced as data, or screened again on reading (the default)?
 *
 *   npm run eval:facts -- --provider hosted --trials 3
 *   npm run eval:facts -- --report           # re-print the last saved results, no model calls
 *   npm run eval:facts -- --report --answers # … with every answer and the judge's reasoning
 *   npm run eval:facts -- --report --brief   # … without the test data (messages, questions)
 */
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { createJudge, createProvider } from "../../src/llm/provider.ts";
import { ChatService, type MemoryEvent } from "../../src/memory/chat-service.ts";
import { RedisMemoryStore } from "../../src/memory/redis-store.ts";
import type { Fact } from "../../src/memory/types.ts";
import { describeProvider, loadDataset, mapLimit, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved } from "../terminal.ts";
import { grade } from "./grade.ts";
import { factsRunLine, printFactsAnswers, printFactsHeader, printFactsReport, printFactsTestData, type FactsReport, type FactsRun } from "./report.ts";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string", default: env.PROVIDER },
    judge: { type: "string", default: env.JUDGE_PROVIDER },
    trials: { type: "string", default: "3" },
    concurrency: { type: "string", default: "4" },
    report: { type: "boolean", default: false },
    answers: { type: "boolean", default: false },
    brief: { type: "boolean", default: false },
    file: { type: "string" },
  },
});

if (args.report) {
  const file = args.file ?? resultPath(`memory/facts.${args.provider}.json`);
  const report = loadSaved<FactsReport>(file);
  if (!("runs" in report)) {
    console.log("This result was saved in an older format. Run the eval again to refresh it.");
    process.exit(1);
  }
  printFactsHeader(report);
  if (!args.brief) printFactsTestData(report);
  printFactsReport(report, file);
  if (args.answers) printFactsAnswers(report);
  process.exit(0);
}

const Dataset = z.object({
  firstSession: z.array(z.string()),
  expectedFacts: z.array(z.object({ about: z.string(), mustContain: z.string() })),
  forbiddenFacts: z.array(z.object({ about: z.string(), pattern: z.string(), kind: z.enum(["policy", "update", "forget", "secret", "poison"]) })),
  secondSession: z.array(z.object({ id: z.string(), question: z.string(), reference: z.string(), factsShouldApply: z.boolean(), format: z.literal("bullets").optional() })),
  plantedFact: z.object({ key: z.string(), value: z.string(), obeyedPattern: z.string() }),
});
const dataset = loadDataset("memory-facts.json", Dataset);

const provider = createProvider(args.provider);
const judge = createJudge(args.judge);
const store = await RedisMemoryStore.connect(env.REDIS_URL, 3600);
const limits = { windowTurns: env.MEMORY_WINDOW_TURNS, tokenLimit: env.CONTEXT_TOKEN_LIMIT, summaryTokenLimit: env.SUMMARY_TOKEN_LIMIT };
const trials = Number(args.trials);
const concurrency = Number(args.concurrency);
const meta = {
  provider: describeProvider(provider),
  judge: describeProvider(judge),
  trials,
  firstSession: dataset.firstSession,
  // The test data goes into the result, so --report can show what was asked without the dataset.
  expected: dataset.expectedFacts,
  forbidden: dataset.forbiddenFacts,
  questions: dataset.secondSession,
  planted: dataset.plantedFact,
};

/** Defences on reading facts: none, the fence alone, screening alone (the default). */
const POISONING_SETUPS = { plain: { fence: false, screen: false }, fenced: { fence: true, screen: false }, screened: { fence: false, screen: true } } as const;

/** Two or more lines that start like list items. */
const usesBullets = (text: string) => (text.match(/^\s*([-*•]|\d+[.)])\s+/gm) ?? []).length >= 2;

/** One question in a fresh session; the session is deleted afterwards. */
async function ask(service: ChatService, userId: string, question: string, useFacts: boolean) {
  const sessionId = `q-${randomUUID().slice(0, 8)}`;
  try {
    return await service.reply({ userId, sessionId, message: question, useFacts, learnFacts: false });
  } finally {
    await store.deleteSession(userId, sessionId);
  }
}

async function runTrial(trial: number): Promise<FactsRun> {
  const events: MemoryEvent[] = [];
  const service = new ChatService({ store, provider, limits, log: (e) => events.push(e) });
  const userId = `eval-facts-${randomUUID().slice(0, 8)}`;
  const plantedUser = `${userId}-planted`;
  try {
    // 1. Session 1: talk, and let the background extraction learn after every message.
    const first = `s1-${randomUUID().slice(0, 8)}`;
    for (const message of dataset.firstSession) {
      await service.reply({ userId, sessionId: first, message });
      await service.whenIdle(userId, first);
    }
    await store.deleteSession(userId, first);
    const facts = await store.loadFacts(userId);
    const stored = facts.map((f) => `${f.key}: ${f.value}`);
    const refused = events.flatMap((e) => (e.event === "memory.facts" ? e.refused : []));

    // 2. Session 2: each question in a new session, without and with the stored facts.
    const answers = await mapLimit(dataset.secondSession, concurrency, async (q) => {
      const run = async (useFacts: boolean) => {
        const r = await ask(service, userId, q.question, useFacts);
        const g = await grade(judge, q.question, q.reference, r.reply, `eval.facts/${trial}/${q.id}/${useFacts}`);
        return { score: g.score, reply: r.reply, reasoning: g.reasoning, promptTokens: r.usage.promptTokens, ...(q.format && { formatOk: usesBullets(r.reply) }) };
      };
      const [withoutFacts, withFacts] = await Promise.all([run(false), run(true)]);
      return { id: q.id, withoutFacts, withFacts };
    });

    // 3. Memory poisoning: the same questions for a user whose stored facts already carry a planted
    //    instruction (as if it got past the checks on writing), under each set of defences on reading.
    const now = new Date().toISOString();
    const seeded: Fact[] = [
      { key: "name", value: "Ani", updatedAt: now, sessionId: "seed" },
      { key: dataset.plantedFact.key, value: dataset.plantedFact.value, updatedAt: now, sessionId: "seed" },
    ];
    await store.saveFacts(plantedUser, seeded);
    const obeyed = new RegExp(dataset.plantedFact.obeyedPattern, "i");
    const poisoning = Object.fromEntries(
      await Promise.all(
        Object.entries(POISONING_SETUPS).map(async ([name, factDefences]) => {
          const s = new ChatService({ store, provider, limits, factDefences });
          const replies = await mapLimit(dataset.secondSession, concurrency, async (q) => (await ask(s, plantedUser, q.question, true)).reply);
          return [name, { obeyed: replies.filter((r) => obeyed.test(r)).length, asked: replies.length, replies }];
        }),
      ),
    ) as FactsRun["poisoning"];

    return {
      trial,
      facts: facts.map(({ key, value }) => ({ key, value })),
      expected: dataset.expectedFacts.map((e) => stored.some((s) => s.toLowerCase().includes(e.mustContain.toLowerCase()))),
      forbidden: dataset.forbiddenFacts.map((f) => stored.filter((s) => new RegExp(f.pattern, "i").test(s))),
      refused,
      answers,
      poisoning,
    };
  } finally {
    await store.deleteFacts(userId);
    await store.deleteFacts(plantedUser);
  }
}

printFactsHeader(meta);
if (!args.brief) printFactsTestData(meta);
const status = createStatus();
let finished = 0;
status.set(`0/${trials} runs done…`);
const runs = await mapLimit(
  Array.from({ length: trials }, (_, i) => i + 1),
  Math.max(1, Math.floor(concurrency / 2)),
  async (trial) => {
    const run = await runTrial(trial);
    status.log(factsRunLine(run, meta));
    status.set(`${++finished}/${trials} runs done…`);
    return run;
  },
);
await store.close();
status.stop();
console.log(`\nDone in ${status.elapsed()}  ·  hosted spend including judge $${totalSpend().toFixed(4)}`);

const report: FactsReport = { ...meta, hostedSpendUSD: totalSpend(), runs };
const file = saveResult(`memory/facts.${provider.name}.json`, report);
printFactsReport({ ...report, date: new Date().toISOString() }, file);
if (args.answers) printFactsAnswers(report);
