/**
 * Measures ticket extraction against gold labels: how often the output is valid (parses and
 * matches the schema) and how often every field is correct, per prompt variant and output mode.
 * The repair turn is off unless --repair is given, so it cannot hide prompt weaknesses.
 *
 *   npm run eval:extraction -- --provider local --variant naive --mode instructions
 *   npm run eval:extraction -- --provider hosted --variant production --runs 3
 *   npm run eval:extraction -- --provider local --variant all
 */
import { parseArgs } from "node:util";
import { z } from "zod";
import { extractTicket, OUTPUT_MODES, type OutputMode } from "../../src/extraction/extractor.ts";
import { Ticket } from "../../src/extraction/ticket.ts";
import { totalSpend } from "../../src/llm/budget.ts";
import { createProvider } from "../../src/llm/provider.ts";
import { describeProvider, loadDataset, mapLimit, median, saveResult } from "../shared.ts";
import { wrongFields } from "./scoring.ts";
import { isPromptVariant, PROMPT_VARIANTS, type PromptVariant } from "./variants.ts";

const { values: args } = parseArgs({
  options: {
    provider: { type: "string", default: "local" },
    variant: { type: "string", default: "production" },
    mode: { type: "string", default: "json_schema" },
    runs: { type: "string", default: "1" },
    repair: { type: "boolean", default: false },
    only: { type: "string" },
  },
});
const mode = args.mode as OutputMode;
if (!OUTPUT_MODES.includes(mode)) throw new Error(`--mode must be one of ${OUTPUT_MODES.join(" | ")}`);
const variants = args.variant === "all" ? (Object.keys(PROMPT_VARIANTS) as PromptVariant[]) : [args.variant];
if (!variants.every(isPromptVariant)) throw new Error(`--variant must be "all" or one of ${Object.keys(PROMPT_VARIANTS).join(" | ")}`);
const provider = createProvider(args.provider);
const RUNS = Number(args.runs);

const Dataset = z.object({ referenceDate: z.iso.date(), items: z.array(z.object({ id: z.string(), message: z.string(), gold: Ticket })) });
const dataset = loadDataset("extraction.json", Dataset);
const items = args.only ? dataset.items.filter((i) => args.only!.split(",").includes(i.id)) : dataset.items;
const FIELD_COUNT = Object.keys(Ticket.shape).length;

async function evaluate(variant: PromptVariant) {
  console.log(`\n${describeProvider(provider)} · variant=${variant} · mode=${mode}${args.repair ? " · repair" : ""} · ${items.length} messages × ${RUNS}`);
  const runs = [];
  for (let run = 0; run < RUNS; run++) {
    // Local inference handles one request at a time; hosted requests can overlap.
    const results = await mapLimit(items, provider.local ? 1 : 5, async (item) => {
      const r = await extractTicket(provider, item.message, {
        today: dataset.referenceDate,
        mode,
        prompt: PROMPT_VARIANTS[variant],
        repair: args.repair,
        tag: `eval.extraction/${variant}/${item.id}`,
      });
      const wrong = r.ticket ? wrongFields(r.ticket, item.gold) : [];
      const pass = Boolean(r.ticket) && wrong.length === 0;
      if (!pass) {
        const reason = r.failure
          ? `${r.failure.kind}: ${r.failure.detail.split("\n").slice(0, 2).join(" ")}`
          : wrong.map((f) => `${f}=${JSON.stringify(r.ticket![f])} (expected ${JSON.stringify(item.gold[f])})`).join(", ");
        console.log(`  ✗ ${item.id.padEnd(26)} ${reason}`);
      }
      return { id: item.id, pass, valid: Boolean(r.ticket), failure: r.failure, wrongFields: wrong, attempts: r.attempts, raw: r.raw, latencyMs: r.latencyMs, costUSD: r.costUSD };
    });

    const valid = results.filter((r) => r.valid).length;
    const summary = {
      valid,
      pass: results.filter((r) => r.pass).length,
      total: results.length,
      parseErrors: results.filter((r) => r.failure?.kind === "parse").length,
      schemaErrors: results.filter((r) => r.failure?.kind === "schema").length,
      wrongValues: results.filter((r) => r.valid && !r.pass).length,
      fieldAccuracy: valid ? +(1 - results.reduce((n, r) => n + r.wrongFields.length, 0) / (valid * FIELD_COUNT)).toFixed(3) : 0,
      repaired: results.filter((r) => r.attempts > 1).length,
      medianLatencyMs: Math.round(median(results.map((r) => r.latencyMs))),
      costUSD: +results.reduce((n, r) => n + r.costUSD, 0).toFixed(6),
    };
    console.log(
      `  run ${run + 1}: pass ${summary.pass}/${summary.total} · valid ${summary.valid} · parse ${summary.parseErrors} · schema ${summary.schemaErrors} · ` +
        `wrong ${summary.wrongValues} · field accuracy ${summary.fieldAccuracy} · ${summary.medianLatencyMs}ms · $${summary.costUSD}`,
    );
    runs.push({ summary, results });
  }

  const effort = provider.reasoningEffort ?? "default";
  const suffix = `${args.repair ? ".repair" : ""}${args.only ? ".partial" : ""}`;
  saveResult(`extraction/${provider.name}.${effort}.${mode}.${variant}${suffix}.json`, {
    provider: describeProvider(provider),
    variant,
    mode,
    repair: args.repair,
    referenceDate: dataset.referenceDate,
    runs,
  });
}

for (const variant of variants) await evaluate(variant);
console.log(`\nHosted spend: $${totalSpend().toFixed(4)}`);
