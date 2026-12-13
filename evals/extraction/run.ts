/**
 * Measures ticket extraction against gold labels: how often the output is valid (parses and
 * matches the schema) and how often every field is correct, per prompt variant and output mode.
 * The repair turn is off unless --repair is given, so it cannot hide prompt weaknesses.
 *
 *   npm run eval:extraction -- --provider local --variant naive --mode instructions
 *   npm run eval:extraction -- --provider hosted --variant production --runs 3
 *   npm run eval:extraction -- --provider local --variant all
 *   npm run eval:extraction -- --provider local --reasoning none
 *   npm run eval:extraction -- --report       # re-print the saved results, no model calls
 *
 * Each message is shown in full: the message, expected vs extracted per field, and where the date
 * and amount came from. Repeat runs show only the messages that failed; --brief shows one line
 * per message throughout.
 *
 * The production variant runs at the extractor's own reasoning setting; the other variants run at
 * the provider's default, so they measure what the prompt alone achieves. --reasoning overrides both.
 *
 * Regression gate: --min-pass and --min-field-acc (fractions, e.g. 0.9 and 0.98) fail the command
 * with exit code 1 when the mean over runs falls below them, so a prompt or code change that makes
 * extraction worse cannot go unnoticed. `npm run eval:extraction:gate` runs it with the project's
 * thresholds.
 */
import { parseArgs } from "node:util";
import { z } from "zod";
import { EXTRACTION_REASONING_EFFORT, extractTicket, OUTPUT_MODES, type ExtractionResult, type OutputMode } from "../../src/extraction/extractor.ts";
import { Ticket } from "../../src/extraction/ticket.ts";
import { env, ReasoningEffort } from "../../src/config/env.ts";
import { BudgetExceededError, totalSpend } from "../../src/llm/budget.ts";
import { createProvider } from "../../src/llm/provider.ts";
import { describeProvider, loadDataset, mapLimit, median, resultPath, saveResult } from "../shared.ts";
import { createStatus, loadSaved, paint } from "../terminal.ts";
import { bestProduction, checkGate, loadAblation, printAblation, printCard, printCards, printFields, printHeader, printItem, printReport, printRun, type ItemResult } from "./report.ts";
import { wrongFields } from "./scoring.ts";
import { isPromptVariant, PROMPT_VARIANTS, type PromptVariant } from "./variants.ts";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string", default: env.PROVIDER },
    variant: { type: "string", default: "production" },
    mode: { type: "string", default: "json_schema" },
    runs: { type: "string", default: "1" },
    repair: { type: "boolean", default: false },
    only: { type: "string" },
    reasoning: { type: "string" },
    report: { type: "boolean", default: false },
    brief: { type: "boolean", default: false },
    "min-pass": { type: "string" },
    "min-field-acc": { type: "string" },
  },
});

const fraction = (name: string, value: string | undefined) => {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!(n >= 0 && n <= 1)) throw new Error(`--${name} must be a fraction between 0 and 1, e.g. 0.9`);
  return n;
};
const gate = { pass: fraction("min-pass", args["min-pass"]), fieldAccuracy: fraction("min-field-acc", args["min-field-acc"]) };

const Dataset = z.object({ referenceDate: z.iso.date(), items: z.array(z.object({ id: z.string(), message: z.string(), gold: Ticket })) });
const dataset = loadDataset("extraction.json", Dataset);

if (args.report) {
  const dir = resultPath("extraction/");
  const rows = loadAblation(dir, args.provider, args.mode);
  const instructions = args.mode === "instructions" ? [] : loadAblation(dir, args.provider, "instructions");
  console.log();
  console.log(paint("bold", "Structured extraction") + paint("dim", `  ·  saved runs for ${args.provider}, ${args.mode}`));
  const best = bestProduction(rows);
  if (best && !args.brief) {
    console.log(paint("dim", `  production prompt, reasoning ${best.reasoning}: every message of run 1, then the failures of later runs`));
    printCards(best.saved, dataset.items, best.saved.referenceDate ?? dataset.referenceDate);
  }
  console.log();
  printAblation(rows, dir, instructions);
  if (best) printFields(best.saved);
  printReport(rows, dir, instructions);
  process.exit(0);
}

const mode = args.mode as OutputMode;
if (!OUTPUT_MODES.includes(mode)) throw new Error(`--mode must be one of ${OUTPUT_MODES.join(" | ")}`);
const variants = args.variant === "all" ? (Object.keys(PROMPT_VARIANTS) as PromptVariant[]) : [args.variant];
if (!variants.every(isPromptVariant)) throw new Error(`--variant must be "all" or one of ${Object.keys(PROMPT_VARIANTS).join(" | ")}`);
const provider = createProvider(args.provider);
const reasoningOverride = args.reasoning ? ReasoningEffort.parse(args.reasoning) : undefined;
const RUNS = Number(args.runs);

const items = args.only ? dataset.items.filter((i) => args.only!.split(",").includes(i.id)) : dataset.items;
const FIELD_COUNT = Object.keys(Ticket.shape).length;

const status = createStatus();

async function evaluate(variant: PromptVariant) {
  const reasoningEffort = reasoningOverride ?? (variant === "production" ? EXTRACTION_REASONING_EFFORT : (provider.reasoningEffort ?? "none"));
  printHeader(describeProvider(provider), variant, mode, reasoningEffort, items.length, RUNS, args.repair);
  const runs = [];
  for (let run = 0; run < RUNS; run++) {
    let done = 0;
    status.set(`  run ${run + 1}/${RUNS}  0/${items.length} messages…`);
    // Local inference handles one request at a time; hosted requests can overlap.
    const results = await mapLimit(items, provider.local ? 1 : 5, async (item) => {
      const r = await extractTicket(provider, item.message, {
        today: dataset.referenceDate,
        mode,
        prompt: PROMPT_VARIANTS[variant],
        reasoningEffort,
        repair: args.repair,
        tag: `eval.extraction/${variant}/${item.id}`,
      }).catch((e: Error): ExtractionResult => {
        // A failed request (network, timeout) fails this message, not the whole run; an exhausted
        // budget still stops it.
        if (e instanceof BudgetExceededError) throw e;
        return { failure: { kind: "request", detail: e.message }, raw: "", attempts: 0, costUSD: 0, latencyMs: 0 };
      });
      const wrong = r.ticket ? wrongFields(r.ticket, item.gold) : [];
      const pass = Boolean(r.ticket) && wrong.length === 0;
      const reason = pass
        ? ""
        : r.failure
          ? `${r.failure.kind}: ${r.failure.detail.split("\n").slice(0, 2).join(" ")}`
          : wrong.map((f) => `${f}=${JSON.stringify(r.ticket![f])} (expected ${JSON.stringify(item.gold[f])})`).join(", ");
      const result: ItemResult & { costUSD: number } = { id: item.id, pass, valid: Boolean(r.ticket), failure: r.failure, wrongFields: wrong, attempts: r.attempts, raw: r.raw, latencyMs: r.latencyMs, costUSD: r.costUSD };
      status.clear();
      // The first run shows every message in full; later runs only the failures.
      if (!args.brief && (run === 0 || !pass)) printCard(++done, items.length, item, result, dataset.referenceDate);
      else printItem(++done, items.length, item.id, pass, reason, r.latencyMs);
      status.set(`  run ${run + 1}/${RUNS}  ${done}/${items.length} messages…`);
      return result;
    });
    status.clear();

    const valid = results.filter((r) => r.valid).length;
    const summary = {
      valid,
      pass: results.filter((r) => r.pass).length,
      total: results.length,
      parseErrors: results.filter((r) => r.failure?.kind === "parse").length,
      schemaErrors: results.filter((r) => r.failure?.kind === "schema").length,
      otherErrors: results.filter((r) => r.failure && r.failure.kind !== "parse" && r.failure.kind !== "schema").length,
      wrongValues: results.filter((r) => r.valid && !r.pass).length,
      fieldAccuracy: valid ? +(1 - results.reduce((n, r) => n + r.wrongFields.length, 0) / (valid * FIELD_COUNT)).toFixed(3) : 0,
      // Wrong values per field among the valid tickets, so a drop in one field stays visible.
      fieldErrors: Object.fromEntries(Object.keys(Ticket.shape).map((f) => [f, results.filter((r) => r.wrongFields.includes(f)).length])),
      repaired: results.filter((r) => r.attempts > 1).length,
      medianLatencyMs: Math.round(median(results.map((r) => r.latencyMs))),
      costUSD: +results.reduce((n, r) => n + r.costUSD, 0).toFixed(6),
    };
    if (!args.brief) console.log();
    printRun(run + 1, summary);
    runs.push({ summary, results });
  }

  const suffix = `${args.repair ? ".repair" : ""}${args.only ? ".partial" : ""}`;
  return saveResult(`extraction/${provider.name}.${reasoningEffort}.${mode}.${variant}${suffix}.json`, {
    provider: describeProvider(provider),
    reasoningEffort,
    variant,
    mode,
    repair: args.repair,
    referenceDate: dataset.referenceDate,
    runs,
  });
}

const saved: string[] = [];
const summaries: { variant: string; runs: { summary: { pass: number; total: number; fieldAccuracy: number } }[] }[] = [];
for (const variant of variants) {
  const file = await evaluate(variant);
  saved.push(file);
  summaries.push({ variant, runs: loadSaved<{ runs: { summary: { pass: number; total: number; fieldAccuracy: number } }[] }>(file).runs });
}
status.stop();
console.log(`\nDone in ${status.elapsed()}  ·  hosted spend $${totalSpend().toFixed(4)}`);
console.log();
// The ablation table from every saved run for this provider and mode, including the ones just written.
const dir = resultPath("extraction/");
const ablation = loadAblation(dir, provider.name, mode);
printAblation(ablation, dir);
if (saved.length === 1) printFields(loadSaved(saved[0]!));
printReport(ablation, saved.length === 1 ? saved[0] : dir);
if (gate.pass !== undefined || gate.fieldAccuracy !== undefined) {
  const failed = summaries.filter((s) => !checkGate(s.variant, s.runs.map((r) => r.summary), gate));
  if (failed.length) process.exit(1);
}
