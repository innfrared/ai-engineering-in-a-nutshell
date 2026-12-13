/**
 * Runs the tool-calling assistant through fixed scenarios, several trials each, and checks tool
 * usage, answers and the path taken (extra calls, tool errors, steps, tokens).
 *
 *   npm run eval:agent -- --provider hosted              # 5 trials per scenario
 *   npm run eval:agent -- --trials 10 --only compare-cities
 *   npm run eval:agent -- --report                       # re-print the last saved results, no model calls
 *
 * Each scenario is shown in full: the question (and earlier turns), what a correct run does, the
 * tool calls with their results, the answer, and every trial. --full stops cutting long answers;
 * --brief shows one line per scenario instead.
 */
import { parseArgs } from "node:util";
import { runAgent } from "../../src/agent/agent.ts";
import { createDefaultTools } from "../../src/agent/tools/index.ts";
import { env } from "../../src/config/env.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { createJudge, createProvider } from "../../src/llm/provider.ts";
import { describeProvider, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved, progressPrefix } from "../terminal.ts";
import { fromSaved, printCard, printHeader, printReport, printScenario, type Report, type ScenarioResult, type Trial } from "./report.ts";
import { extraCalls, SCENARIOS } from "./scenarios.ts";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string", default: env.PROVIDER },
    trials: { type: "string", default: "5" },
    only: { type: "string" },
    report: { type: "boolean", default: false },
    file: { type: "string" },
    brief: { type: "boolean", default: false },
    full: { type: "boolean", default: false },
  },
});
const cardOptions = { maxLines: args.full ? Infinity : 14 };

if (args.report) {
  const file = args.file ?? resultPath(`agent/${args.provider}.json`);
  const report = fromSaved(loadSaved(file));
  printHeader(report.provider, report.scenarios.length, report.trials, report.judge);
  // Older result files lack the wording of what was expected; the scenarios supply it.
  const scenario = (id: string) => SCENARIOS.find((s) => s.id === id);
  report.scenarios.forEach((s, i) => {
    const full = { ...s, history: s.history ?? scenario(s.id)?.history, expected: s.expected ?? scenario(s.id)?.expected };
    args.brief ? printScenario(i + 1, report.scenarios.length, full) : printCard(i + 1, report.scenarios.length, full, cardOptions);
  });
  printReport(report, file);
  process.exit(0);
}

const trials = Number(args.trials);
if (!Number.isInteger(trials) || trials < 1) throw new Error(`--trials must be a positive integer, got "${args.trials}"`);
const scenarios = SCENARIOS.filter((s) => !args.only || args.only.split(",").includes(s.id));
const provider = createProvider(args.provider);
const judge = createJudge(provider.name);
printHeader(describeProvider(provider), scenarios.length, trials, describeProvider(judge));
const status = createStatus();

const results: ScenarioResult[] = [];
for (const [i, scenario] of scenarios.entries()) {
  const runs: Trial[] = [];
  for (let t = 1; t <= trials; t++) {
    status.set(`${progressPrefix(i + 1, scenarios.length, scenario.id, 19)}trial ${t}/${trials}  ${scenario.question}`);
    const r = await runAgent(provider, scenario.question, { tools: createDefaultTools(), history: scenario.history, judge, tag: `eval.agent/${scenario.id}/${t}` });
    // An answer the user never saw (withheld by a check) fails whatever the scenario check says.
    const failure = r.stopReason === "unverified" ? `answer withheld (${r.verification?.problem})` : scenario.check(r);
    runs.push({
      pass: !failure,
      failure,
      answer: r.answer,
      stopReason: r.stopReason,
      toolCalls: r.toolCalls,
      extraCalls: extraCalls(scenario.expectedCalls, r.toolCalls),
      steps: r.steps,
      checkedBy: r.verification?.by ?? null,
      inputTokens: r.usage.inputTokens,
      outputTokens: r.usage.outputTokens,
      costUSD: r.costUSD,
      latencyMs: r.latencyMs,
    });
  }
  const result: ScenarioResult = { id: scenario.id, question: scenario.question, history: scenario.history, expected: scenario.expected, trials: runs };
  results.push(result);
  status.clear();
  args.brief ? printScenario(i + 1, scenarios.length, result) : printCard(i + 1, scenarios.length, result, cardOptions);
}
status.stop();
console.log(`\nDone in ${status.elapsed()}  ·  hosted spend $${totalSpend().toFixed(4)}`);

const report: Report = { date: new Date().toISOString(), provider: describeProvider(provider), judge: describeProvider(judge), trials, scenarios: results };
const file = args.only ? null : saveResult(`agent/${provider.name}.json`, report);
printReport(report, file ?? undefined);
if (args.only) console.log("\n(not saved: --only runs a subset)");
