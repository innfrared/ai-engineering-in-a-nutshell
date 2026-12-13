/**
 * Compares the local and hosted models on a fixed prompt set: answer quality (pairwise LLM judge
 * against reference answers), time to first token, total latency, decode speed and cost.
 *
 *   npm run eval:models                       # 3 runs per prompt per model, judged
 *   npm run eval:models -- --runs 1 --only factual,coding --no-judge
 *   npm run eval:models -- --report           # re-print the last saved results, no model calls
 *
 * Each question is shown in full: the prompt, the expected answer, both answers and the judge's
 * reasoning. --full stops cutting long answers; --brief shows one line per question instead.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { totalSpend } from "../../src/llm/budget.ts";
import { chat } from "../../src/llm/chat.ts";
import { createJudge, createProvider, type Provider } from "../../src/llm/provider.ts";
import { describeProvider, loadDataset, median, resultPath, saveResult } from "../shared.ts";
import { judgePair } from "./judge.ts";
import { createStatus, formatMs, progressPrefix } from "../terminal.ts";
import { printCard, printHeader, printReport, printRow, type Report, type Row, type Summary } from "./report.ts";

const { values: args } = parseArgs({
  options: {
    runs: { type: "string", default: "3" },
    only: { type: "string" },
    "no-judge": { type: "boolean", default: false },
    judge: { type: "string", default: "hosted" },
    full: { type: "boolean", default: false },
    brief: { type: "boolean", default: false },
    // Kept so older commands still work; the answers are always shown now.
    answers: { type: "boolean", default: false },
    report: { type: "boolean", default: false },
    file: { type: "string" },
  },
});

const Dataset = z.array(z.object({ id: z.string(), prompt: z.string(), reference: z.string() }));
const all = loadDataset("model-comparison.json", Dataset);
const cardOptions = { maxLines: args.full ? Infinity : 14 };
const show = (i: number, n: number, row: Row, models: Report["models"]) =>
  args.brief ? printRow(i, n, row) : printCard(i, n, row, models, cardOptions);

if (args.report) {
  const file = args.file ?? resultPath("model-comparison/results.json");
  const report = JSON.parse(readFileSync(file, "utf8")) as Report;
  printHeader(report.models, report.rows.length, report.runs);
  // Older result files don't store the prompt and reference; the dataset has them.
  const byId = new Map(all.map((p) => [p.id, p]));
  report.rows.forEach((row, i) => show(i + 1, report.rows.length, { prompt: byId.get(row.id)?.prompt, reference: byId.get(row.id)?.reference, ...row }, report.models));
  printReport(report, file);
  process.exit(0);
}

const RUNS = Number(args.runs);
const prompts = args.only ? all.filter((p) => args.only!.split(",").includes(p.id)) : all;

const local = createProvider("local");
const hosted = createProvider("hosted");
const judge = args["no-judge"] ? null : createJudge(args.judge);
const models = { local: describeProvider(local), hosted: describeProvider(hosted), judge: judge ? describeProvider(judge) : "none" };

// Identical system prompt for both models; sampling settings come from each provider.
const SYSTEM = "You are a helpful, precise assistant. Follow the requested format exactly.";

printHeader(models, prompts.length, RUNS);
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

interface Sample {
  text: string;
  ttftMs: number;
  latencyMs: number;
  tokensPerSecond: number;
  outputTokens: number;
  costUSD: number;
}

async function sample(provider: Provider, prompt: string, tag: string): Promise<Sample> {
  // Safety cap: at temperature 0 a small local model can loop; the longest real answer was ~500 tokens.
  const r = await chat(provider, { messages: [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }], max_completion_tokens: 2048 }, { tag });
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
for (const [i, item] of prompts.entries()) {
  const prefix = progressPrefix(i + 1, prompts.length, item.id);
  const samples = { local: [] as Sample[], hosted: [] as Sample[] };
  for (const [name, provider] of [["local", local], ["hosted", hosted]] as const) {
    // Sequential on purpose: concurrent requests would distort the latency measurements.
    for (let run = 0; run < RUNS; run++) {
      status.set(`${prefix}${name} run ${run + 1}/${RUNS}…`);
      samples[name].push(await sample(provider, item.prompt, `eval.models/${item.id}/${name}/${run}`));
    }
  }
  const summary = { local: summarize(samples.local), hosted: summarize(samples.hosted) };
  const answers = { local: samples.local[0]!.text, hosted: samples.hosted[0]!.text };
  let verdict = null;
  if (judge) {
    status.set(`${prefix}judging (both orders)…`);
    verdict = await judgePair(judge, item.prompt, item.reference, answers.local, answers.hosted, `eval.models/${item.id}/judge`);
  }
  const row = { id: item.id, prompt: item.prompt, reference: item.reference, summary, verdict, answers };
  rows.push(row);
  status.clear();
  show(i + 1, prompts.length, row, models);
}
status.stop();
console.log(`\nDone in ${status.elapsed()}  ·  hosted spend including judge $${totalSpend().toFixed(4)}`);

const partial = Boolean(args.only) || RUNS < 3 || !judge;
const report: Report = { runs: RUNS, models, rows };
const file = saveResult(`model-comparison/results${partial ? ".partial" : ""}.json`, report);
printReport({ ...report, date: new Date().toISOString() }, file);
