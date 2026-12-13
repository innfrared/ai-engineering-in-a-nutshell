/**
 * Extracts a support ticket from one message with the production prompt and prints it.
 *
 *   npm run extract -- "Please cancel order C-2210 before it ships tomorrow!!"
 *   npm run extract -- --provider hosted --today 2026-12-05 "…"
 *   npm run extract -- --reasoning none "…"   (skip thinking: about 5× faster, less accurate)
 *   npm run extract -- --json "…"             (print the ticket as JSON only)
 */
import { parseArgs, styleText } from "node:util";
import { EXTRACTION_REASONING_EFFORT, extractTicket, OUTPUT_MODES, type OutputMode } from "../extraction/extractor.ts";
import { env, ReasoningEffort } from "../config/env.ts";
import { createProvider } from "../llm/provider.ts";
import { exitWithFriendlyError } from "./errors.ts";
import { costPart, countPart, modelPart, statsLine, totalPart } from "./stats.ts";
import { ticketLines } from "./ticket-view.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    provider: { type: "string", default: env.PROVIDER },
    mode: { type: "string", default: "json_schema" },
    reasoning: { type: "string" },
    /** Reference date for "tomorrow", "next Tuesday"…; defaults to the local date. */
    today: { type: "string", default: new Date().toLocaleDateString("sv-SE") },
    json: { type: "boolean", default: false },
  },
});
const message = positionals.join(" ");
if (!message || !OUTPUT_MODES.includes(values.mode as OutputMode)) {
  console.error(`usage: npm run extract -- [--provider hosted|local] [--mode ${OUTPUT_MODES.join("|")}] [--reasoning none|low|…] [--today YYYY-MM-DD] "message"`);
  process.exit(1);
}

const reasoningEffort = values.reasoning ? ReasoningEffort.parse(values.reasoning) : EXTRACTION_REASONING_EFFORT;
const provider = createProvider(values.provider);
const r = await extractTicket(provider, message, {
  today: values.today,
  mode: values.mode as OutputMode,
  reasoningEffort,
  tag: "cli.extract",
}).catch(exitWithFriendlyError);

if (values.json) {
  // Machine-readable: the ticket alone, or nothing and a non-zero exit when the output was invalid.
  if (r.ticket) console.log(JSON.stringify(r.ticket, null, 2));
  else console.error(`Invalid output (${r.failure?.kind} error): ${r.failure?.detail}`);
  process.exit(r.ticket ? 0 : 1);
}
if (r.ticket) for (const line of ticketLines(r.ticket, { draft: r.draft })) console.log(line);
else console.log(`${styleText("red", `Invalid output (${r.failure?.kind} error):`)}\n${r.failure?.detail}\n\n${styleText("bold", "Raw model output:")}\n${styleText("dim", r.raw)}`);
console.log(
  `\n${statsLine([
    modelPart(provider.model, provider.name),
    { value: reasoningEffort, color: "yellow", before: "reasoning " },
    { value: values.today, color: "yellow", before: "today " },
    { ...countPart(r.attempts, "attempt"), after: r.attempts > 1 ? " attempts (repaired)" : " attempt" },
    costPart(r.costUSD),
    totalPart(r.latencyMs),
  ])}`,
);
