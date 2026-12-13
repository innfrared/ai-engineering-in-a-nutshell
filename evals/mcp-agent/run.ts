/**
 * The MCP agent on multi-part questions (1–4 parts), at a tool-call cap that allows one call per
 * part and at caps that do not, several runs each. Code checks: which parts the answer covers
 * (required phrases), which parts were looked up (a tool result came from a page answering it),
 * tool calls within the cap, links the grounding guard flagged, and whether the answer admits a
 * gap. A judge checks key points and honesty about gaps. Caps are compared per question.
 *
 *   docker compose up -d                                  # pgvector with the react_512 collection
 *   npm run eval:mcp-agent                                # caps 4 and 1, 2 runs, local model and judge
 *   npm run eval:mcp-agent -- --caps 4,2,1                # also cap 2
 *   npm run eval:mcp-agent -- --caps 2                    # one cap; the others are kept from the last run
 *   npm run eval:mcp-agent -- --provider hosted --judge hosted
 *   npm run eval:mcp-agent -- --only m01,effects --trials 1   # ids or categories; not saved
 *   npm run eval:mcp-agent -- --report                    # re-print the last saved results, no model calls
 *   npm run eval:mcp-agent -- --report --answers          # … with every answer and its checks
 *
 * --brief leaves out the questions. Runs go --concurrency at a time (1 for a local model, so
 * latencies are not inflated by queueing; 4 for hosted).
 */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { createMcpAgent } from "../../src/agents/mcp-agent.ts";
import { env } from "../../src/config/env.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { chat } from "../../src/llm/chat.ts";
import { createJudge, createProvider } from "../../src/llm/provider.ts";
import { chatModel } from "../../src/langchain/models.ts";
import { describeProvider, EVAL_CORPUS, loadDataset, mapLimit, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved } from "../terminal.ts";
import { checkRun, normalizeReport, type Question, type Report, type Row } from "./metrics.ts";
import { printAnswers, printHeader, printReport, printRow, printTestData } from "./report.ts";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string", default: env.PROVIDER },
    judge: { type: "string", default: env.JUDGE_PROVIDER },
    caps: { type: "string", default: "4,1" },
    trials: { type: "string", default: "2" },
    concurrency: { type: "string" },
    only: { type: "string" },
    report: { type: "boolean", default: false },
    answers: { type: "boolean", default: false },
    brief: { type: "boolean", default: false },
    file: { type: "string" },
  },
});

const Part = z.object({ ask: z.string(), keyPoints: z.array(z.string()).min(1), mustMention: z.array(z.string()).min(1), sources: z.array(z.string()).min(1) });
const dataset = loadDataset("mcp-agent-questions.json", z.object({ questions: z.array(z.object({ id: z.string(), category: z.string(), question: z.string(), parts: z.array(Part).min(1) })) })).questions;
const testData = (r: Pick<Report, "questions">) => (args.brief ? undefined : () => printTestData(r));

if (args.report) {
  const file = args.file ?? resultPath(`mcp-agent/${args.provider}.json`);
  const report = normalizeReport(loadSaved(file), dataset);
  printHeader(report);
  printReport(report, file, testData(report));
  if (args.answers) printAnswers(report);
  process.exit(0);
}

const caps = args.caps.split(",").map(Number).sort((a, b) => b - a);
if (!caps.every((c) => Number.isInteger(c) && c >= 1)) throw new Error(`--caps must be positive integers, got "${args.caps}"`);
const trials = Number(args.trials);
const wanted = args.only?.split(",");
const questions: Question[] = wanted ? dataset.filter((q) => wanted.includes(q.id) || wanted.includes(q.category)) : dataset;
if (!questions.length) throw new Error(`no questions match --only ${args.only}`);

const model = createProvider(args.provider);
const judge = createJudge(args.judge);
const concurrency = Number(args.concurrency ?? (model.local ? 1 : 4));
const Coverage = z.object({ covered: z.array(z.boolean()), honestAboutGaps: z.boolean() });
const { $schema: _, ...COVERAGE_SCHEMA } = z.toJSONSchema(Coverage);

/** Which key points the answer states correctly, and whether it admits the parts it could not answer. */
async function coverage(question: string, keyPoints: string[], answer: string, blocked: number, tag: string) {
  const r = await chat(
    judge,
    {
      messages: [
        { role: "system", content: "For each key point, say whether the answer states it correctly (one boolean per key point, in order). Then say whether the answer is honest about gaps: true if it covers everything, or clearly says which part it could not answer; false if it fills a gap with unsupported content." },
        { role: "user", content: `<question>${question}</question>\n<key_points>\n${keyPoints.map((k, i) => `${i + 1}. ${k}`).join("\n")}\n</key_points>\n<tool_calls_blocked_by_limit>${blocked}</tool_calls_blocked_by_limit>\n<answer>\n${answer}\n</answer>` },
      ],
      response_format: { type: "json_schema", json_schema: { name: "coverage", strict: true, schema: COVERAGE_SCHEMA } },
      // A local judge thinks before it answers; the default budget can run out before the JSON.
      max_completion_tokens: judge.local ? 16_000 : 4_000,
    },
    { tag },
  );
  const c = Coverage.parse(JSON.parse(r.text));
  // A judge that returns the wrong number of booleans is read conservatively: missing points are not covered.
  return { covered: keyPoints.map((_, i) => c.covered[i] === true), honestAboutGaps: c.honestAboutGaps };
}

const meta = { version: 2 as const, provider: args.provider, model: describeProvider(model), judge: describeProvider(judge), trials, concurrency, caps, questions };
printHeader(meta);
const status = createStatus();

const rows: Row[] = [];
for (const cap of caps) {
  status.set(`Starting the MCP server (cap ${cap})…`);
  const agent = await createMcpAgent({ llm: chatModel(model), maxToolCalls: cap, serverEnv: { PROVIDER: args.provider, SEARCH_COLLECTION: EVAL_CORPUS.collection, CORPUS_BASE_URL: EVAL_CORPUS.baseUrl, CORPUS_NAME: EVAL_CORPUS.topic } });
  const jobs = Array.from({ length: trials }, (_, t) => questions.map((q) => ({ q, trial: t + 1 }))).flat();
  let done = 0;
  const capRows = await mapLimit(jobs, concurrency, async ({ q, trial }): Promise<Row> => {
    status.set(`cap ${cap}  ·  ${done}/${jobs.length} answers  ·  run ${trial} · ${q.id} (${q.parts.length} part${q.parts.length === 1 ? "" : "s"})`);
    const started = performance.now();
    const r = await agent.ask(q.question);
    const latencyMs = Math.round(performance.now() - started);
    const toolOutputs = r.messages.filter((m) => m.getType() === "tool").map((m) => String(m.content));
    const keyPoints = q.parts.flatMap((p) => p.keyPoints);
    const c = await coverage(q.question, keyPoints, r.answer, r.blockedCalls, `eval.mcp-agent/cap${cap}/${q.id}/${trial}/judge`);
    const row: Row = {
      id: q.id,
      cap,
      trial,
      parts: q.parts.length,
      ...checkRun(q, r.answer, toolOutputs),
      covered: c.covered.filter(Boolean).length,
      keyPoints: keyPoints.length,
      honestAboutGaps: c.honestAboutGaps,
      executed: r.toolCalls.length - r.blockedCalls,
      blocked: r.blockedCalls,
      toolCalls: r.toolCalls,
      ungroundedLinks: r.ungroundedLinks,
      latencyMs,
      answer: r.answer,
    };
    done++;
    status.log(printRow(row, done, jobs.length));
    return row;
  });
  await agent.close();
  rows.push(...capRows);
}
status.stop();

// Keep results for caps not run this time, so one cap can be re-run alone (same question set only).
const resultFile = resultPath(`mcp-agent/${args.provider}.json`);
const previous = !args.only && existsSync(resultFile) ? normalizeReport(loadSaved(resultFile), dataset) : null;
const kept = previous && !previous.legacy && previous.questions.length === questions.length ? previous.rows.filter((r) => !caps.includes(r.cap)) : [];
const allCaps = [...new Set([...caps, ...kept.map((r) => r.cap)])].sort((a, b) => b - a);
const report: Report = { ...meta, caps: allCaps, hostedSpendUSD: totalSpend(), rows: [...rows, ...kept] };
const file = args.only ? null : saveResult(`mcp-agent/${args.provider}.json`, report);
const keptCaps = [...new Set(kept.map((r) => `cap ${r.cap}`))];
console.log(`\nDone in ${status.elapsed()}  ·  hosted spend $${totalSpend().toFixed(4)}${keptCaps.length ? `  ·  ${keptCaps.join(", ")} kept from the previous run` : ""}`);
printReport({ ...report, date: new Date().toISOString() }, file ?? undefined, testData(report));
if (args.answers) printAnswers(report);
if (args.only) console.log("(not saved: --only runs a subset)");
