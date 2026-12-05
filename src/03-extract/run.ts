/**
 * Task 3 — measure how often extraction fails, per prompt version and output mode.
 *
 *   npm run extract -- --provider local --mode prompt --prompt v1
 *   npm run extract -- --provider hosted --mode json_schema --prompt v3 --runs 3
 *   npm run extract -- ... --repair          # report with one self-repair turn (reported separately)
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { getProvider, parseProviderArg } from "../lib/config.ts";
import { mapLimit } from "../lib/concurrency.ts";
import { spent } from "../lib/llm.ts";
import { diffFields, extract, MODES, type Mode } from "./extract.ts";
import { isPromptVersion } from "./prompts.ts";
import { Ticket } from "./schema.ts";

const { values: opts } = parseArgs({
  options: {
    provider: { type: "string", default: "local" },
    mode: { type: "string", default: "json_schema" },
    prompt: { type: "string", default: "v8" },
    runs: { type: "string", default: "1" },
    repair: { type: "boolean", default: false },
    only: { type: "string" },
  },
});
const mode = opts.mode as Mode;
if (!MODES.includes(mode)) throw new Error(`--mode must be one of ${MODES.join("|")}`);
if (!isPromptVersion(opts.prompt)) throw new Error(`unknown --prompt ${opts.prompt}`);
const version = opts.prompt;
const provider = getProvider(parseProviderArg(["--provider", opts.provider]));
const RUNS = Number(opts.runs);

const Dataset = z.object({ referenceDate: z.string(), items: z.array(z.object({ id: z.string(), message: z.string(), gold: Ticket })) });
const data = Dataset.parse(JSON.parse(readFileSync(new URL("../../data/extraction.json", import.meta.url), "utf8")));
const items = opts.only ? data.items.filter((i) => opts.only!.split(",").includes(i.id)) : data.items;

const effort = provider.reasoningEffort ? `-re_${provider.reasoningEffort}` : "";
const label = `${provider.name}:${provider.model}${effort} mode=${mode} prompt=${version}${opts.repair ? " +repair" : ""}`;
console.log(`${label} — ${items.length} messages × ${RUNS} run(s)\n`);

const runs = [];
for (let run = 0; run < RUNS; run++) {
  // Local inference is one-at-a-time on this machine; hosted calls can overlap.
  const results = await mapLimit(items, provider.local ? 1 : 5, async (item) => {
    const r = await extract(provider, item.message, { version, mode, referenceDate: data.referenceDate, repair: opts.repair, tag: `03-extract/${item.id}` });
    const wrong = r.ticket ? diffFields(r.ticket, item.gold) : [];
    const pass = !!r.ticket && wrong.length === 0;
    const why = r.failure ? `${r.failure.kind}: ${r.failure.detail.split("\n").slice(0, 2).join(" ")}` : wrong.map((f) => `${f}=${JSON.stringify(r.ticket![f])} (want ${JSON.stringify(item.gold[f])})`).join(", ");
    console.log(`${pass ? "✓" : "✗"} ${item.id.padEnd(26)} ${r.attempts > 1 ? "[repaired] " : ""}${pass ? "" : why}`);
    return { id: item.id, pass, valid: !!r.ticket, failure: r.failure, wrongFields: wrong, attempts: r.attempts, raw: r.raw, latencyMs: r.latencyMs, costUSD: r.costUSD };
  });

  const n = results.length;
  const valid = results.filter((r) => r.valid).length;
  const pass = results.filter((r) => r.pass).length;
  const fieldsTotal = valid * Object.keys(Ticket.shape).length;
  const fieldsWrong = results.reduce((s, r) => s + r.wrongFields.length, 0);
  const summary = {
    valid: `${valid}/${n}`,
    pass: `${pass}/${n}`,
    parseErrors: results.filter((r) => r.failure?.kind === "parse").length,
    schemaErrors: results.filter((r) => r.failure?.kind === "schema").length,
    wrongValues: results.filter((r) => r.valid && !r.pass).length,
    fieldAccuracy: fieldsTotal ? +(1 - fieldsWrong / fieldsTotal).toFixed(3) : 0,
    repaired: results.filter((r) => r.attempts > 1).length,
    medianLatencyMs: Math.round(results.map((r) => r.latencyMs).sort((a, b) => a - b)[n >> 1] ?? 0),
    costUSD: +results.reduce((s, r) => s + r.costUSD, 0).toFixed(6),
  };
  console.log(`\nrun ${run + 1}: valid ${summary.valid} | pass ${summary.pass} | parse ${summary.parseErrors} schema ${summary.schemaErrors} wrong ${summary.wrongValues} | field acc ${summary.fieldAccuracy} | $${summary.costUSD}\n`);
  runs.push({ summary, results });
}

const dir = new URL("../../results/03-extract/", import.meta.url);
mkdirSync(dir, { recursive: true });
const file = new URL(`${provider.name}${effort}-${mode}-${version}${opts.repair ? "-repair" : ""}${opts.only ? "-partial" : ""}.json`, dir);
writeFileSync(file, JSON.stringify({ date: new Date().toISOString(), label, model: provider.model, referenceDate: data.referenceDate, runs }, null, 2));
console.log(`saved ${file.pathname} (hosted spend $${spent().toFixed(4)})`);
