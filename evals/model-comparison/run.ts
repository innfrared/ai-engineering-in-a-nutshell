/**
 * Compares the local and hosted models on a fixed, categorised prompt set: answer quality (code
 * checks on every run, and a pairwise LLM judge that also grades each answer against a reference),
 * time to first token, total latency, decode speed and cost.
 *
 *   npm run eval:models                                 # 3 runs per prompt per model, every run judged
 *   npm run eval:models -- --judge-runs 1               # judge only the first run (a third of the judge cost)
 *   npm run eval:models -- --judge local                # free, but qwen3 then grades its own answers
 *   npm run eval:models -- --only code,f-austen --runs 1 --no-judge   # categories or ids; saved as .partial
 *   npm run eval:models -- --limit 2 --runs 1 --no-judge              # the first 2 prompts, a smoke test
 *   npm run eval:models -- --report                     # re-print the last saved results, no model calls
 *   npm run eval:models -- --report --answers           # … with every answer, its checks and the judge's reasoning
 *
 * Local and hosted answer in parallel (different machines, so neither slows the other); each side's
 * runs are sequential so its latency is not distorted. --sequential runs one side after the other.
 * A hosted judge works on one prompt while the next is generated. --brief leaves out the prompts.
 */
import { parseArgs } from "node:util";
import { z } from "zod";
import { totalSpend } from "../../src/llm/budget.ts";
import { chat } from "../../src/llm/chat.ts";
import { createJudge, createProvider, type Provider } from "../../src/llm/provider.ts";
import { describeProvider, loadDataset, mapLimit, median, resultPath, saveResult } from "../shared.ts";
import { createStatus, formatMs, loadSaved, progressPrefix } from "../terminal.ts";
import { Check, runChecks } from "./checks.ts";
import { judgePair, type PairVerdict } from "./judge.ts";
import { printCard, printHeader, printReport, printRow, printTestData } from "./report.ts";
import { toItems, type Item, type Report, type Row, type Sample, type Side, type Summary } from "./stats.ts";

const { values: args } = parseArgs({
  options: {
    runs: { type: "string", default: "3" },
    only: { type: "string" },
    limit: { type: "string" },
    "no-judge": { type: "boolean", default: false },
    judge: { type: "string", default: "hosted" },
    // Runs judged per prompt; every run by default.
    "judge-runs": { type: "string" },
    concurrency: { type: "string", default: "4" },
    sequential: { type: "boolean", default: false },
    answers: { type: "boolean", default: false },
    full: { type: "boolean", default: false },
    brief: { type: "boolean", default: false },
    report: { type: "boolean", default: false },
    file: { type: "string" },
  },
});

const Dataset = z.array(z.object({ id: z.string(), category: z.string(), prompt: z.string(), reference: z.string(), checks: z.array(Check) }));
const all = loadDataset("model-comparison.json", Dataset);
const cardOptions = { maxLines: args.full ? Infinity : 14 };
const testData = (items: Item[]) => (args.brief ? undefined : () => printTestData(items, { maxLines: args.full ? Infinity : 4 }));

if (args.report) {
  const file = args.file ?? resultPath("model-comparison/results.json");
  const report = loadSaved<Report>(file);
  // Files saved before categories, repeats and checks get them from the dataset; checks are re-run on the saved answers.
  const items = toItems(report, all);
  printHeader(report.models, items.length, report.runs, report.judgeRuns ?? 1);
  if (args.answers) items.forEach((item, i) => printCard(i + 1, items.length, item, report.models, cardOptions));
  printReport(report, items, file, testData(items));
  process.exit(0);
}

const RUNS = Number(args.runs);
if (!Number.isInteger(RUNS) || RUNS < 1) throw new Error(`--runs must be a positive integer, got "${args.runs}"`);
const JUDGE_RUNS = Math.min(RUNS, Number(args["judge-runs"] ?? RUNS));
if (!Number.isInteger(JUDGE_RUNS) || JUDGE_RUNS < 1) throw new Error(`--judge-runs must be a positive integer, got "${args["judge-runs"]}"`);
const wanted = args.only?.split(",");
let prompts = wanted ? all.filter((p) => wanted.includes(p.id) || wanted.includes(p.category)) : all;
if (args.limit) prompts = prompts.slice(0, Number(args.limit));
if (!prompts.length) throw new Error(`no prompts match --only ${args.only}`);

const local = createProvider("local");
const hosted = createProvider("hosted");
const judge = args["no-judge"] ? null : createJudge(args.judge);
const models = { local: describeProvider(local), hosted: describeProvider(hosted), judge: judge ? describeProvider(judge) : "none" };
const providers: Record<Side, Provider> = { local, hosted };

// Identical system prompt for both models; sampling settings come from each provider.
const SYSTEM = "You are a helpful, precise assistant. Follow the requested format exactly.";

printHeader(models, prompts.length, RUNS, judge ? JUDGE_RUNS : 0);
const status = createStatus();

// The first local call loads the model into memory, which takes seconds; keep it out of the numbers.
// It also checks both endpoints answer before the run starts.
const warm: string[] = [];
for (const p of [local, hosted]) {
  status.set(`Warming up ${p.name} (${p.model})…`);
  const started = performance.now();
  try {
    await chat(p, { messages: [{ role: "user", content: "ping" }], max_completion_tokens: 16 }, { tag: "eval.models/warmup" });
  } catch (error) {
    status.stop();
    const hint = p.local ? `Is Ollama running (ollama serve) with ${p.model} pulled?` : "Check OPENAI_API_KEY, OPENAI_BASE_URL and credits.";
    console.error(`✗ ${p.name} (${p.model}) did not answer: ${(error as Error).message}\n  ${hint}`);
    process.exit(1);
  }
  warm.push(`${p.name} ✓ ${formatMs(performance.now() - started)}`);
}
status.clear();
console.log(`Warm-up   ${warm.join("   ")}\n`);

async function sample(provider: Provider, item: (typeof prompts)[number], tag: string): Promise<Sample> {
  // Safety cap: at temperature 0 a small local model can loop; the longest real answer was ~500 tokens.
  const r = await chat(provider, { messages: [{ role: "system", content: SYSTEM }, { role: "user", content: item.prompt }], max_completion_tokens: 2048 }, { tag });
  const outputTokens = r.usage?.completion_tokens ?? 0;
  const ttftMs = r.ttftMs ?? r.latencyMs;
  return {
    text: r.text,
    ttftMs,
    latencyMs: r.latencyMs,
    // Decode speed: output tokens over the time after the first token.
    tokensPerSecond: outputTokens / Math.max((r.latencyMs - ttftMs) / 1000, 1e-3),
    outputTokens,
    costUSD: r.costUSD ?? 0,
    finishReason: r.completion.choices[0]?.finish_reason ?? null,
    checks: runChecks(item.checks, r.text),
  };
}

const summarize = (samples: Sample[]): Summary => ({
  ttftMs: median(samples.map((s) => s.ttftMs)),
  latencyMs: median(samples.map((s) => s.latencyMs)),
  latencyRangeMs: [Math.min(...samples.map((s) => s.latencyMs)), Math.max(...samples.map((s) => s.latencyMs))],
  tokensPerSecond: median(samples.map((s) => s.tokensPerSecond)),
  outputTokens: median(samples.map((s) => s.outputTokens)),
  costUSD: median(samples.map((s) => s.costUSD)),
});

const rows: Row[] = [];
let printed = Promise.resolve();
for (const [i, item] of prompts.entries()) {
  const prefix = progressPrefix(i + 1, prompts.length, item.id, 18);
  const progress: Record<Side, string> = { local: "waiting", hosted: "waiting" };
  const redraw = () => status.set(`${prefix}local ${progress.local} · hosted ${progress.hosted}`);
  const lane = async (side: Side) => {
    const out: Sample[] = [];
    for (let run = 0; run < RUNS; run++) {
      progress[side] = `run ${run + 1}/${RUNS}…`;
      redraw();
      out.push(await sample(providers[side], item, `eval.models/${item.id}/${side}/${run}`));
    }
    progress[side] = "done";
    redraw();
    return out;
  };
  const samples = { local: [] as Sample[], hosted: [] as Sample[] };
  if (args.sequential) {
    samples.local = await lane("local");
    samples.hosted = await lane("hosted");
  } else [samples.local, samples.hosted] = await Promise.all([lane("local"), lane("hosted")]);

  // Run i's local answer is judged against run i's hosted answer, for the first JUDGE_RUNS runs.
  const judging: Promise<PairVerdict[]> = judge
    ? mapLimit([...Array(JUDGE_RUNS).keys()], Number(args.concurrency), (run) =>
        judgePair(judge, item.prompt, item.reference, samples.local[run]!.text, samples.hosted[run]!.text, `eval.models/${item.id}/judge/${run}`),
      )
    : Promise.resolve([]);
  const finish = async () => {
    const verdicts = await judging;
    const row: Row = {
      id: item.id,
      category: item.category,
      prompt: item.prompt,
      reference: item.reference,
      summary: { local: summarize(samples.local), hosted: summarize(samples.hosted) },
      verdict: verdicts[0] ?? null,
      verdicts,
      answers: { local: samples.local[0]!.text, hosted: samples.hosted[0]!.text },
      samples,
    };
    rows[i] = row;
    const [shown] = toItems({ runs: RUNS, models, rows: [row] }, all);
    status.clear();
    if (args.answers) printCard(i + 1, prompts.length, shown!, models, cardOptions);
    else printRow(i + 1, prompts.length, shown!);
  };
  // A hosted judge works while the next prompt is generated; a local one would compete with it for Ollama.
  printed = printed.then(finish);
  if (judge?.local) await printed;
}
status.set(judge ? "Waiting for the judge…" : "");
await printed;
status.stop();
console.log(`\nDone in ${status.elapsed()}  ·  hosted spend including judge $${totalSpend().toFixed(4)}`);

const partial = Boolean(args.only || args.limit) || RUNS < 3 || !judge;
const report: Report = { runs: RUNS, judgeRuns: judge ? JUDGE_RUNS : 0, models, hostedSpendUSD: totalSpend(), rows };
const file = saveResult(`model-comparison/results${partial ? ".partial" : ""}.json`, report);
const items = toItems(report, all);
printReport({ ...report, date: new Date().toISOString() }, items, file, testData(items));
