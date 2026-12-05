/**
 * Compares the local and hosted models on a fixed prompt set: answer quality (pairwise LLM judge
 * against reference answers), time to first token, total latency, decode speed and cost.
 *
 *   npm run eval:models                       # 3 runs per prompt per model, judged
 *   npm run eval:models -- --runs 1 --only factual,coding --no-judge
 */
import { parseArgs } from "node:util";
import { z } from "zod";
import { env } from "../../src/config/env.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { chat } from "../../src/llm/chat.ts";
import { createProvider } from "../../src/llm/provider.ts";
import { describeProvider, loadDataset, median, saveResult } from "../shared.ts";
import { judgePair } from "./judge.ts";

const { values: args } = parseArgs({
  options: { runs: { type: "string", default: "3" }, only: { type: "string" }, "no-judge": { type: "boolean", default: false } },
});
const RUNS = Number(args.runs);

const Dataset = z.array(z.object({ id: z.string(), prompt: z.string(), reference: z.string() }));
const all = loadDataset("model-comparison.json", Dataset);
const prompts = args.only ? all.filter((p) => args.only!.split(",").includes(p.id)) : all;

const local = createProvider("local");
const hosted = createProvider("hosted");
const judge = createProvider("hosted", { model: env.JUDGE_MODEL, reasoningEffort: "low" });

// Identical system prompt for both models; sampling settings come from each provider.
const SYSTEM = "You are a helpful, precise assistant. Follow the requested format exactly.";

// The first local call loads the model into memory, which takes seconds; keep it out of the numbers.
for (const p of [local, hosted]) {
  await chat(p, { messages: [{ role: "user", content: "ping" }], max_completion_tokens: 16 }, { tag: "eval.models/warmup" });
}

interface Sample {
  text: string;
  ttftMs: number;
  latencyMs: number;
  tokensPerSecond: number;
  outputTokens: number;
  costUSD: number;
}

async function sample(provider: typeof local, prompt: string, tag: string): Promise<Sample> {
  const r = await chat(provider, { messages: [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }] }, { tag });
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

const summarize = (samples: Sample[]) => ({
  ttftMs: median(samples.map((s) => s.ttftMs)),
  latencyMs: median(samples.map((s) => s.latencyMs)),
  latencyRangeMs: [Math.min(...samples.map((s) => s.latencyMs)), Math.max(...samples.map((s) => s.latencyMs))],
  tokensPerSecond: median(samples.map((s) => s.tokensPerSecond)),
  outputTokens: median(samples.map((s) => s.outputTokens)),
  costUSD: median(samples.map((s) => s.costUSD)),
});

const rows = [];
for (const item of prompts) {
  const samples = { local: [] as Sample[], hosted: [] as Sample[] };
  for (const [name, provider] of [["local", local], ["hosted", hosted]] as const) {
    // Sequential on purpose: concurrent requests would distort the latency measurements.
    for (let run = 0; run < RUNS; run++) samples[name].push(await sample(provider, item.prompt, `eval.models/${item.id}/${name}/${run}`));
  }
  const summary = { local: summarize(samples.local), hosted: summarize(samples.hosted) };
  const answers = { local: samples.local[0]!.text, hosted: samples.hosted[0]!.text };
  const verdict = args["no-judge"] ? null : await judgePair(judge, item.prompt, item.reference, answers.local, answers.hosted, `eval.models/${item.id}/judge`);

  rows.push({ id: item.id, summary, verdict, answers });
  console.log(
    `${item.id.padEnd(16)} local ${summary.local.latencyMs.toFixed(0).padStart(6)}ms  hosted ${summary.hosted.latencyMs.toFixed(0).padStart(6)}ms  ` +
      `hosted $${summary.hosted.costUSD.toFixed(6)}  winner: ${verdict?.winner ?? "-"}${verdict && !verdict.consistent ? " (position-inconsistent)" : ""}`,
  );
}

const partial = Boolean(args.only) || RUNS < 3 || args["no-judge"];
const file = saveResult(`model-comparison/results${partial ? ".partial" : ""}.json`, {
  runs: RUNS,
  models: { local: describeProvider(local), hosted: describeProvider(hosted), judge: describeProvider(judge) },
  rows,
});
console.log(`\nHosted spend (including judge): $${totalSpend().toFixed(4)} → ${file}`);
