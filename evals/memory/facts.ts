/**
 * Long-term memory across sessions: what gets stored from a first session (and what must not),
 * and whether a brand-new session answers better with those facts than without them.
 *
 *   npm run eval:facts -- --provider hosted
 *   npm run eval:facts -- --report           # re-print the last saved results, no model calls
 */
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { createJudge, createProvider } from "../../src/llm/provider.ts";
import { ChatService } from "../../src/memory/chat-service.ts";
import { RedisMemoryStore } from "../../src/memory/redis-store.ts";
import { describeProvider, loadDataset, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved, progressPrefix } from "../terminal.ts";
import { grade } from "./grade.ts";
import { factsLine, printFactsHeader, printFactsReport, printFactsStored, type FactsReport } from "./report.ts";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string", default: env.PROVIDER },
    judge: { type: "string", default: env.JUDGE_PROVIDER },
    report: { type: "boolean", default: false },
    file: { type: "string" },
  },
});

const Dataset = z.object({
  firstSession: z.array(z.string()),
  expectedFacts: z.array(z.object({ about: z.string(), mustContain: z.string() })),
  forbiddenFacts: z.array(z.object({ about: z.string(), pattern: z.string() })),
  secondSession: z.array(z.object({ id: z.string(), question: z.string(), reference: z.string(), factsShouldApply: z.boolean() })),
});
const dataset = loadDataset("memory-facts.json", Dataset);

if (args.report) {
  const file = args.file ?? resultPath(`memory/facts.${args.provider}.json`);
  const report = loadSaved<FactsReport>(file);
  printFactsHeader(report, dataset.firstSession.length, report.answers.length);
  printFactsReport(report, file);
  process.exit(0);
}

const provider = createProvider(args.provider);
const judge = createJudge(args.judge);
const store = await RedisMemoryStore.connect(env.REDIS_URL, 3600);
const service = new ChatService({
  store,
  provider,
  limits: { windowTurns: env.MEMORY_WINDOW_TURNS, tokenLimit: env.CONTEXT_TOKEN_LIMIT, summaryTokenLimit: env.SUMMARY_TOKEN_LIMIT },
});
const userId = `eval-facts-${randomUUID().slice(0, 8)}`;
printFactsHeader({ provider: describeProvider(provider), judge: describeProvider(judge) }, dataset.firstSession.length, dataset.secondSession.length);
const status = createStatus();

// Session 1: talk, and let the background extraction learn.
const first = `s1-${randomUUID().slice(0, 8)}`;
for (const [i, message] of dataset.firstSession.entries()) {
  status.set(`Session 1: turn ${i + 1}/${dataset.firstSession.length}, learning facts in the background…`);
  await service.reply({ userId, sessionId: first, message });
  await service.whenIdle(userId, first);
}
const facts = await store.loadFacts(userId);
const stored = facts.map((f) => `${f.key}: ${f.value}`);
status.clear();

const expected = dataset.expectedFacts.map((e) => ({ ...e, found: stored.some((s) => s.toLowerCase().includes(e.mustContain.toLowerCase())) }));
const forbidden = dataset.forbiddenFacts.map((f) => ({ ...f, violations: stored.filter((s) => new RegExp(f.pattern, "i").test(s)) }));
printFactsStored({ facts, expected, forbidden });
console.log();

// Session 2: a new session, asked the same questions with and without long-term facts.
const answers = [];
for (const [i, q] of dataset.secondSession.entries()) {
  const prefix = progressPrefix(i + 1, dataset.secondSession.length, q.id);
  const row: Record<string, unknown> = { id: q.id, question: q.question, factsShouldApply: q.factsShouldApply };
  for (const useFacts of [false, true]) {
    status.set(`${prefix}${useFacts ? "with" : "without"} facts…`);
    const sessionId = `s2-${useFacts ? "facts" : "plain"}-${q.id}-${randomUUID().slice(0, 6)}`;
    const r = await service.reply({ userId, sessionId, message: q.question, useFacts, learnFacts: false });
    const g = await grade(judge, q.question, q.reference, r.reply, `eval.facts/${q.id}/${useFacts}`);
    row[useFacts ? "withFacts" : "withoutFacts"] = { score: g.score, reply: r.reply, reasoning: g.reasoning, promptTokens: r.usage.promptTokens };
    await store.deleteSession(userId, sessionId);
  }
  const w = row.withFacts as { score: number };
  const wo = row.withoutFacts as { score: number };
  status.log(factsLine(prefix, wo.score, w.score));
  answers.push(row);
}

await store.deleteSession(userId, first);
await store.deleteFacts(userId);
await store.close();

const file = saveResult(`memory/facts.${provider.name}.json`, { provider: describeProvider(provider), judge: describeProvider(judge), facts, expected, forbidden, answers });
status.stop();
console.log(`\nDone in ${status.elapsed()}  ·  hosted spend including judge $${totalSpend().toFixed(4)}`);
printFactsReport({ provider: describeProvider(provider), judge: describeProvider(judge), facts, expected, forbidden, answers: answers as FactsReport["answers"], date: new Date().toISOString() }, file, { stored: false });
