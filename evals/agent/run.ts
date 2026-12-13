/**
 * Runs the tool-calling assistant through fixed scenarios in seven categories, several trials each,
 * and checks tool usage, answers and the path taken (extra calls, tool errors, steps, tokens).
 * Reports pass^1 and pass^k with 95% intervals over scenarios, per category and overall.
 *
 *   npm run eval:agent                                   # local, 5 trials per scenario, 4 at a time
 *   npm run eval:agent -- --provider hosted              # hosted model, hosted answer-check judge
 *   npm run eval:agent -- --only errors,compare-cities   # categories or scenario ids; not saved
 *   npm run eval:agent -- --judge hosted                 # local model, hosted answer check
 *   npm run eval:agent -- --report                       # re-print the last saved results, no model calls
 *   npm run eval:agent -- --report --answers             # … with every scenario's calls, answers and trials
 *
 * --report also compares with the other provider's saved result when there is one. --brief leaves
 * out the scenario texts; --full stops cutting long answers. Trials run --concurrency at a time;
 * against Ollama that helps only with OLLAMA_NUM_PARALLEL above 1, and latency is measured under
 * that load.
 */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { runAgent } from "../../src/agent/agent.ts";
import { createDefaultTools } from "../../src/agent/tools/index.ts";
import { env } from "../../src/config/env.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { createJudge, createProvider } from "../../src/llm/provider.ts";
import { describeProvider, mapLimit, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved } from "../terminal.ts";
import { fromSaved, liveLine, printCard, printHeader, printReport, printScenario, printTestData, type Report, type ScenarioResult, type Trial } from "./report.ts";
import { extraCalls, SCENARIOS } from "./scenarios.ts";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string", default: env.PROVIDER },
    judge: { type: "string" },
    trials: { type: "string", default: "5" },
    concurrency: { type: "string", default: "4" },
    only: { type: "string" },
    report: { type: "boolean", default: false },
    file: { type: "string" },
    // A result file to compare with; defaults to the other provider's saved result.
    compare: { type: "string" },
    answers: { type: "boolean", default: false },
    brief: { type: "boolean", default: false },
    full: { type: "boolean", default: false },
  },
});
const cardOptions = { maxLines: args.full ? Infinity : 14 };
const testData = (scenarios: ScenarioResult[]) => (args.brief ? undefined : () => printTestData(scenarios));
/** Older result files lack categories and the wording of what was expected; the scenarios supply them. */
const withScenario = (s: ScenarioResult): ScenarioResult => {
  const def = SCENARIOS.find((x) => x.id === s.id);
  return { ...s, category: s.category ?? def?.category, history: s.history ?? def?.history, expected: s.expected ?? def?.expected, maxSteps: s.maxSteps ?? def?.maxSteps };
};
const load = (file: string): Report => {
  const report = fromSaved(loadSaved(file));
  return { ...report, scenarios: report.scenarios.map(withScenario) };
};
/**
 * The other provider's saved result, for the local-vs-hosted comparison, if there is one. Files in
 * the old one-run-per-scenario format came from the Chat Completions agent before the answer check,
 * so they are not compared.
 */
const otherResult = (provider: string): Report | undefined => {
  const file = args.compare ?? resultPath(`agent/${provider === "local" ? "hosted" : "local"}.json`);
  if (!existsSync(file) || !("scenarios" in loadSaved<object>(file))) return undefined;
  return load(file);
};

if (args.report) {
  const file = args.file ?? resultPath(`agent/${args.provider}.json`);
  const report = load(file);
  printHeader(report.provider, report.scenarios.length, report.trials, report.judge, report.concurrency);
  if (args.answers) report.scenarios.forEach((s, i) => printCard(i + 1, report.scenarios.length, s, cardOptions));
  printReport(report, file, testData(report.scenarios), otherResult(report.provider.split(":")[0]!));
  process.exit(0);
}

const trials = Number(args.trials);
if (!Number.isInteger(trials) || trials < 1) throw new Error(`--trials must be a positive integer, got "${args.trials}"`);
const wanted = args.only?.split(",");
const scenarios = SCENARIOS.filter((s) => !wanted || wanted.includes(s.id) || wanted.includes(s.category));
if (!scenarios.length) throw new Error(`no scenarios match --only ${args.only}`);
const provider = createProvider(args.provider);
// The answer-check judge defaults to the model under test, so a local run stays free.
const judge = createJudge(args.judge ?? provider.name);
const concurrency = Number(args.concurrency);
printHeader(describeProvider(provider), scenarios.length, trials, describeProvider(judge), concurrency);
const status = createStatus();

const results: ScenarioResult[] = [];
for (const [i, scenario] of scenarios.entries()) {
  // Marks fill in as trials finish, in whatever order that is.
  const done: (boolean | undefined)[] = Array(trials).fill(undefined);
  const redraw = () => status.set(`${liveLine(i + 1, scenarios.length, scenario.id, done)}  ${scenario.question}`);
  redraw();
  const runs = await mapLimit([...Array(trials).keys()], concurrency, async (t): Promise<Trial> => {
    const r = await runAgent(provider, scenario.question, {
      tools: scenario.tools?.() ?? createDefaultTools(),
      history: scenario.history,
      maxSteps: scenario.maxSteps,
      judge,
      tag: `eval.agent/${scenario.id}/${t + 1}`,
    });
    // An answer the user never saw (withheld by a check) fails whatever the scenario check says.
    const failure = r.stopReason === "unverified" ? `answer withheld (${r.verification?.problem})` : scenario.check(r);
    done[t] = !failure;
    redraw();
    return {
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
    };
  });
  const result: ScenarioResult = {
    id: scenario.id,
    category: scenario.category,
    question: scenario.question,
    history: scenario.history,
    expected: scenario.expected,
    expectedCalls: scenario.expectedCalls,
    maxSteps: scenario.maxSteps,
    trials: runs,
  };
  results.push(result);
  status.clear();
  args.answers ? printCard(i + 1, scenarios.length, result, cardOptions) : printScenario(i + 1, scenarios.length, result);
}
status.stop();
console.log(`\nDone in ${status.elapsed()}  ·  hosted spend $${totalSpend().toFixed(4)}`);

const report: Report = { date: new Date().toISOString(), provider: describeProvider(provider), judge: describeProvider(judge), trials, concurrency, hostedSpendUSD: totalSpend(), scenarios: results };
const file = args.only ? null : saveResult(`agent/${provider.name}.json`, report);
printReport(report, file ?? undefined, testData(results), otherResult(provider.name));
if (args.only) console.log("(not saved: --only runs a subset)");
