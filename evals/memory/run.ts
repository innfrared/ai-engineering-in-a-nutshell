/**
 * Asks the same follow-up questions with no memory, the full history and summary memory, on two
 * conversations: a short one that fits the prompt limit, and a long one that outgrows it, so full
 * history has to drop old turns. Each answer is graded 0–2 by a judge against a reference, and
 * questions with an exact answer are also checked in code.
 *
 *   docker compose up -d
 *   npm run eval:memory -- --provider hosted --trials 3
 *   npm run eval:memory -- --scenarios long --modes summary    # a subset, saved as .partial
 *   npm run eval:memory -- --report                            # re-print the last saved results, no model calls
 *   npm run eval:memory -- --report --answers                  # … with every answer and the judge's reasoning
 *   npm run eval:memory -- --report --brief                    # … without the test data (setup messages, questions)
 */
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { createJudge, createProvider } from "../../src/llm/provider.ts";
import { ChatService, type MemoryEvent } from "../../src/memory/chat-service.ts";
import { RedisMemoryStore } from "../../src/memory/redis-store.ts";
import { MEMORY_MODES, type MemoryMode } from "../../src/memory/types.ts";
import { describeProvider, loadDataset, mapLimit, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved } from "../terminal.ts";
import { grade } from "./grade.ts";
import { printMemoryAnswers, printMemoryHeader, printMemoryReport, printMemoryTestData, runLine, type MemoryReport, type MemoryRun } from "./report.ts";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string", default: env.PROVIDER },
    judge: { type: "string", default: env.JUDGE_PROVIDER },
    trials: { type: "string", default: "3" },
    concurrency: { type: "string", default: "4" },
    window: { type: "string", default: String(env.MEMORY_WINDOW_TURNS) },
    scenarios: { type: "string" },
    modes: { type: "string" },
    report: { type: "boolean", default: false },
    answers: { type: "boolean", default: false },
    brief: { type: "boolean", default: false },
    file: { type: "string" },
  },
});

if (args.report) {
  const file = args.file ?? resultPath(`memory/${args.provider}.json`);
  const report = loadSaved<MemoryReport>(file);
  if (!("runs" in report)) {
    console.log("This result was saved in an older format. Run the eval again to refresh it.");
    process.exit(1);
  }
  printMemoryHeader(report);
  if (!args.brief) printMemoryTestData(report);
  printMemoryReport(report, file);
  if (args.answers) printMemoryAnswers(report);
  process.exit(0);
}

const FollowUp = z.object({
  id: z.string(),
  skill: z.enum(["recall", "combine", "update", "abstain"]),
  question: z.string(),
  reference: z.string(),
  /** Patterns a correct answer must all contain; checked in code, next to the judge's grade. */
  mustMention: z.array(z.string()).optional(),
});
const Dataset = z.object({
  scenarios: z.array(z.object({ id: z.string(), description: z.string(), tokenLimit: z.number(), setup: z.array(z.string()), followUps: z.array(FollowUp) })),
});
const dataset = loadDataset("memory-conversation.json", Dataset);
const scenarios = args.scenarios ? dataset.scenarios.filter((s) => args.scenarios!.split(",").includes(s.id)) : dataset.scenarios;
const modes = (args.modes ? args.modes.split(",") : [...MEMORY_MODES]) as MemoryMode[];
if (!modes.every((m) => MEMORY_MODES.includes(m))) throw new Error(`--modes must be a subset of ${MEMORY_MODES.join(",")}`);
const partial = Boolean(args.scenarios || args.modes);

const provider = createProvider(args.provider);
const judge = createJudge(args.judge);
const store = await RedisMemoryStore.connect(env.REDIS_URL, 3600);
const trials = Number(args.trials);
const windowTurns = Number(args.window);
const meta = {
  provider: describeProvider(provider),
  judge: describeProvider(judge),
  windowTurns,
  summaryTokenLimit: env.SUMMARY_TOKEN_LIMIT,
  trials,
  modes,
  // The test data goes into the result, so --report can show what was asked without the dataset.
  scenarios: scenarios.map(({ id, description, tokenLimit, setup, followUps }) => ({ id, description, tokenLimit, setupTurns: setup.length, setup, followUps })),
};

/** One conversation in one memory mode: replay the setup, then ask and grade every follow-up. */
async function runOne(scenario: (typeof scenarios)[number], mode: MemoryMode, trial: number): Promise<MemoryRun> {
  const events: MemoryEvent[] = [];
  const limits = { windowTurns, tokenLimit: scenario.tokenLimit, summaryTokenLimit: env.SUMMARY_TOKEN_LIMIT };
  const service = new ChatService({ store, provider, limits, log: (e) => events.push(e) });
  const userId = `eval-${randomUUID().slice(0, 8)}`;
  const sessionId = `${scenario.id}-${mode}-${trial}`;
  const turn = async (message: string) => {
    const r = await service.reply({ userId, sessionId, message, mode, useFacts: false });
    // Let background summarization finish, as it would while a person reads and types.
    await service.whenIdle(userId, sessionId);
    return r;
  };
  try {
    for (const message of scenario.setup) await turn(message);
    const followUpStart = events.length;
    const answers: MemoryRun["answers"] = [];
    let lastTurnsInPrompt = 0;
    for (const q of scenario.followUps) {
      const r = await turn(q.question);
      lastTurnsInPrompt = r.context.turnsIncluded;
      const g = await grade(judge, q.question, q.reference, r.reply, `eval.memory/${scenario.id}/${mode}/${trial}/${q.id}`);
      const exact = q.mustMention ? q.mustMention.every((p) => new RegExp(p, "i").test(r.reply)) : null;
      answers.push({ id: q.id, score: g.score, exact, reasoning: g.reasoning, reply: r.reply, promptTokens: r.usage.promptTokens, latencyMs: r.latencyMs, costUSD: r.usage.costUSD });
    }
    const during = events.slice(followUpStart);
    const summaries = during.filter((e) => e.event === "memory.summary");
    return {
      scenario: scenario.id,
      mode,
      trial,
      answers,
      // Full history only: earlier turns missing from the prompt of the last question. (Summary mode
      // condenses them instead, and no memory leaves them all out by design.)
      droppedTurns: mode === "full" ? scenario.setup.length + scenario.followUps.length - 1 - lastTurnsInPrompt : 0,
      earlierTurns: scenario.setup.length + scenario.followUps.length - 1,
      memoryCostUSD: summaries.reduce((n, e) => n + e.costUSD, 0),
      memoryCalls: summaries.reduce((n, e) => n + e.calls, 0),
      errors: events.filter((e) => e.event === "memory.error").length,
      finalSummary: (await store.loadSession(userId, sessionId)).summary,
    };
  } finally {
    await store.deleteSession(userId, sessionId);
  }
}

printMemoryHeader(meta);
if (!args.brief) printMemoryTestData(meta);
const status = createStatus();
const jobs = scenarios.flatMap((s) => modes.flatMap((m) => Array.from({ length: trials }, (_, t) => ({ s, m, t: t + 1 }))));
let finished = 0;
status.set(`0/${jobs.length} conversations done…`);
const runs = await mapLimit(jobs, Number(args.concurrency), async ({ s, m, t }) => {
  const run = await runOne(s, m, t);
  status.log(runLine(run, s.followUps.length));
  status.set(`${++finished}/${jobs.length} conversations done…`);
  return run;
});
await store.close();
status.stop();
console.log(`\nDone in ${status.elapsed()}  ·  hosted spend including judge $${totalSpend().toFixed(4)}`);

const report: MemoryReport = { ...meta, hostedSpendUSD: totalSpend(), runs };
const file = saveResult(`memory/${provider.name}${partial ? ".partial" : ""}.json`, report);
printMemoryReport({ ...report, date: new Date().toISOString() }, file);
if (args.answers) printMemoryAnswers(report);
