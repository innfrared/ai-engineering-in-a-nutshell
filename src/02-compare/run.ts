/**
 * Task 2 — local (Ollama) vs hosted model on 10 prompts: quality, latency, cost.
 *
 *   npm run compare                      # 3 runs per prompt per model, judged
 *   npm run compare -- --runs 1 --only factual,coding --no-judge
 */
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { env, getProvider, type Provider } from "../lib/config.ts";
import { chat, spent } from "../lib/llm.ts";
import { judgePair } from "./judge.ts";

const { values: opts } = parseArgs({
  options: { runs: { type: "string", default: "3" }, only: { type: "string" }, "no-judge": { type: "boolean", default: false } },
});
const RUNS = Number(opts.runs);

const Prompts = z.array(z.object({ id: z.string(), prompt: z.string(), reference: z.string() }));
const all = Prompts.parse(JSON.parse(readFileSync(new URL("../../data/prompts.json", import.meta.url), "utf8")));
const prompts = opts.only ? all.filter((p) => opts.only!.split(",").includes(p.id)) : all;

const providers = [getProvider("local"), getProvider("hosted")];
const judge: Provider = { ...getProvider("hosted"), model: env.JUDGE_MODEL, reasoningEffort: "low" };

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

// Same system prompt for both. Sampling comes from the provider: temperature 0 locally,
// default on hosted reasoning models (they reject a custom temperature).
const SYSTEM = "You are a helpful, precise assistant. Follow the requested format exactly.";

// Warm-up: the first Ollama call loads the model into memory (seconds); don't count it.
for (const p of providers) await chat(p, { messages: [{ role: "user", content: "ping" }], max_completion_tokens: 16 }, { tag: "02-compare/warmup" });

type Sample = { text: string; ttftMs: number; latencyMs: number; tokPerSec: number; inTok: number; outTok: number; costUSD: number };
const rows = [];

for (const item of prompts) {
  const samples: Record<string, Sample[]> = {};
  for (const p of providers) {
    samples[p.name] = [];
    for (let run = 0; run < RUNS; run++) {
      const r = await chat(
        p,
        { messages: [{ role: "system", content: SYSTEM }, { role: "user", content: item.prompt }] },
        { tag: `02-compare/${item.id}/${run}` },
      );
      const out = r.usage?.completion_tokens ?? 0;
      const ttft = r.ttftMs ?? r.latencyMs;
      samples[p.name]!.push({
        text: r.text,
        ttftMs: ttft,
        latencyMs: r.latencyMs,
        // Decode speed: output tokens over the time after the first token.
        tokPerSec: out / Math.max((r.latencyMs - ttft) / 1000, 1e-3),
        inTok: r.usage?.prompt_tokens ?? 0,
        outTok: out,
        costUSD: r.costUSD ?? 0,
      });
    }
  }

  const summary = Object.fromEntries(
    Object.entries(samples).map(([name, s]) => [
      name,
      {
        ttftMs: median(s.map((x) => x.ttftMs)),
        latencyMs: median(s.map((x) => x.latencyMs)),
        latencyRangeMs: [Math.min(...s.map((x) => x.latencyMs)), Math.max(...s.map((x) => x.latencyMs))],
        tokPerSec: median(s.map((x) => x.tokPerSec)),
        outTok: median(s.map((x) => x.outTok)),
        costUSD: median(s.map((x) => x.costUSD)),
      },
    ]),
  );

  // Judge the first run of each model.
  const verdict = opts["no-judge"]
    ? null
    : await judgePair(judge, item.prompt, item.reference, samples.local![0]!.text, samples.hosted![0]!.text, `02-compare/${item.id}/judge`);

  rows.push({ id: item.id, summary, verdict, answers: { local: samples.local![0]!.text, hosted: samples.hosted![0]!.text } });
  const s = summary as Record<string, (typeof summary)[string]>;
  console.log(
    `${item.id.padEnd(16)} local ${s.local!.latencyMs.toFixed(0).padStart(6)}ms  hosted ${s.hosted!.latencyMs.toFixed(0).padStart(6)}ms  ` +
      `hosted $${s.hosted!.costUSD.toFixed(6)}  winner: ${verdict?.winner ?? "-"}${verdict && !verdict.consistent ? " (position-inconsistent)" : ""}`,
  );
}

const out = new URL(`../../results/02-compare${opts.only || RUNS < 3 ? "-partial" : ""}.json`, import.meta.url);
writeFileSync(
  out,
  JSON.stringify({ date: new Date().toISOString(), runs: RUNS, models: providers.map((p) => `${p.name}:${p.model}`), judge: env.JUDGE_MODEL, rows }, null, 2),
);
console.log(`\nTotal hosted spend this run (incl. judge): $${spent().toFixed(4)} → ${out.pathname}`);
