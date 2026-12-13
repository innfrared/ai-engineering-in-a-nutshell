import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ticketLines } from "../../src/cli/ticket-view.ts";
import { parseTicket, type ParseFailure } from "../../src/extraction/extractor.ts";
import type { Ticket } from "../../src/extraction/ticket.ts";
import { median } from "../shared.ts";
import { formatMs, formatUSD, loadSaved, mark, paint, printHeader as header, printSummary, printTable, progressPrefix, shortPath, sum, textWidth, wrapText, type Cell } from "../terminal.ts";

/**
 * Terminal output for the extraction eval: each message in full (the message, expected vs
 * extracted per field, where normalized values came from), a line per run, then the prompt
 * ablation table.
 */

export interface Summary {
  valid: number;
  pass: number;
  total: number;
  parseErrors: number;
  schemaErrors: number;
  /** Truncated or refused output and failed requests; absent from results saved before it existed. */
  otherErrors?: number;
  wrongValues: number;
  fieldAccuracy: number;
  /** Wrong values per field among valid tickets; absent from results saved before it existed. */
  fieldErrors?: Record<string, number>;
  repaired: number;
  medianLatencyMs: number;
  costUSD: number;
}

export interface ItemResult {
  id: string;
  pass: boolean;
  valid: boolean;
  failure?: ParseFailure;
  wrongFields: string[];
  attempts: number;
  raw: string;
  latencyMs: number;
}

export interface Item {
  id: string;
  message: string;
  gold: Ticket;
}

export interface Saved {
  date?: string;
  provider: string;
  reasoningEffort?: string;
  variant: string;
  mode: string;
  repair?: boolean;
  referenceDate?: string;
  runs: { summary: Summary; results?: ItemResult[] }[];
}

/**
 * Cumulative order of every variant that has existed, so older result files (grounded, calendar)
 * still sort where they sat in the ablation they were measured in.
 */
const ORDER: Record<string, { adds: string; retired?: boolean }> = {
  naive: { adds: "field names only" },
  schema: { adds: 'the JSON Schema and "JSON only"' },
  fenced: { adds: "message fenced in <message> tags as untrusted" },
  grounded: { adds: "today's date + fenced message", retired: true },
  rules: { adds: "per-field decision rules" },
  examples: { adds: "worked examples as prior turns" },
  reminder: { adds: "core rule repeated after the message" },
  calendar: { adds: "a 14-day lookup calendar", retired: true },
  production: { adds: "a random delimiter per request" },
};

const modelName = (described: string) => described.replace(/^\w+:/, "");
const passCell = (s: Summary): Cell => [`${s.pass}/${s.total}`, s.pass === s.total ? "green" : s.pass >= s.total * 0.75 ? "yellow" : "red"];

export function printHeader(provider: string, variant: string, mode: string, reasoning: string, messages: number, runs: number, repair: boolean) {
  header("Structured extraction", `variant ${variant} · ${messages} messages × ${runs} run${runs === 1 ? "" : "s"}`, [
    ["model", "cyan", `${modelName(provider)}${paint("dim", `  reasoning ${reasoning}`)}`],
    ["output", "magenta", `${mode}${paint("dim", mode === "json_schema" ? "  the API constrains output to the schema" : "  schema requested in the prompt only")}`],
    ["check", "green", `zod schema, then every field against the gold label${repair ? "; one repair turn allowed" : paint("dim", "  (no repair turn)")}`],
  ]);
}

/** One line for a message, used for repeat runs where only failures get the full view. */
export function printItem(i: number, n: number, id: string, pass: boolean, reason: string, latencyMs: number) {
  console.log(`${progressPrefix(i, n, id, 30)} ${mark(pass)} ${pass ? paint("dim", formatMs(latencyMs)) : paint("red", reason)}`);
}

/** Fields read straight from invalid or older-format output, so a failed message still shows what came back. */
function rawFields(raw: string): Record<string, unknown> | undefined {
  try {
    const json = JSON.parse(raw) as Record<string, unknown>;
    return json && typeof json === "object" ? json : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One message in full: the message, then expected vs extracted for every field. The ticket is
 * rebuilt from the saved model output, so a saved run shows exactly what a live one did.
 */
export function printCard(i: number, n: number, item: Item, result: ItemResult, today: string, maxLines = 8) {
  const parsed = parseTicket(result.raw, today);
  const status = result.pass
    ? paint("green", ` ✓ pass · ${formatMs(result.latencyMs)} `)
    : result.valid
      ? paint("red", ` ✗ ${result.wrongFields.length} field${result.wrongFields.length === 1 ? "" : "s"} wrong `)
      : paint("red", ` ✗ invalid output (${result.failure?.kind ?? "error"}) `);
  const repaired = result.attempts > 1 ? paint("yellow", " repaired ") : "";
  const title = ` ${i}/${n}  ${item.id} `;
  const fill = Math.max(2, textWidth() - title.length - status.replace(/\x1b\[[0-9;]*m/g, "").length - (repaired ? 10 : 0) - 4);
  console.log();
  console.log(paint("dim", "──") + paint("bold", title) + paint("dim", "─".repeat(fill)) + repaired + status + paint("dim", "──"));
  console.log(`  ${paint("bold", "Message")}`);
  for (const line of wrapText(item.message, "    ", maxLines)) console.log(line);
  console.log();
  // Output saved with an earlier draft format no longer parses. The run recorded which fields were
  // wrong, so the others show the expected value and only those get a value read from the raw output.
  const legacy = !parsed.ticket && result.valid;
  const raw = rawFields(result.raw);
  const ticket = parsed.ticket ?? (legacy ? ({ ...item.gold, ...Object.fromEntries(result.wrongFields.map((f) => [f, raw?.[f] ?? "?"])) } as Ticket) : null);
  for (const line of ticketLines(ticket, { draft: parsed.draft, gold: item.gold, fallback: ticket ? undefined : raw, indent: "    " })) console.log(line);
  if (result.failure) {
    console.log();
    console.log(`  ${paint("red", `Invalid output (${result.failure.kind})`)}`);
    for (const line of wrapText(result.failure.detail, "    ", 4)) console.log(paint("red", line));
    console.log(`  ${paint("bold", "Model output")}`);
    for (const line of wrapText(result.raw, "    ", 6)) console.log(paint("dim", line));
  } else if (legacy) {
    console.log(paint("dim", "    (saved with an earlier draft format: correct fields show the expected value, normalization notes are unavailable)"));
  }
}

/**
 * A saved file's messages: every message of the first run in full, then for later runs a
 * one-line result per run and the full view only for the messages that failed.
 */
export function printCards(saved: Saved, items: Item[], today: string) {
  const byId = new Map(items.map((it) => [it.id, it]));
  saved.runs.forEach((run, r) => {
    if (!run.results) return;
    if (r > 0) {
      const failed = run.results.filter((x) => !x.pass);
      console.log();
      console.log(`${paint("bold", `Run ${r + 1}`)}  ${failed.length ? paint("red", `${failed.length} failed`) : paint("green", `${run.summary.pass}/${run.summary.total}, no failures`)}`);
      failed.forEach((x) => byId.has(x.id) && printCard(run.results!.indexOf(x) + 1, run.results!.length, byId.get(x.id)!, x, today));
      return;
    }
    run.results.forEach((x, i) => byId.has(x.id) && printCard(i + 1, run.results!.length, byId.get(x.id)!, x, today));
  });
}

export function printRun(run: number, s: Summary) {
  const [p, style] = passCell(s) as [string, Parameters<typeof paint>[0]];
  console.log(
    `  ${paint("bold", `run ${run}`)}  pass ${paint(style, p)}  ${paint("dim", `valid ${s.valid} · parse errors ${s.parseErrors} · schema errors ${s.schemaErrors}${s.otherErrors ? ` · other errors ${s.otherErrors}` : ""} · wrong values ${s.wrongValues} · field accuracy ${s.fieldAccuracy} · median ${formatMs(s.medianLatencyMs)} · ${formatUSD(s.costUSD)}`)}`,
  );
}

/** "local.none.json_schema.naive.json" → its parts; repair and partial runs are left out of the ablation. */
function parseName(file: string) {
  const m = file.match(/^(\w+)\.(\w+)\.(\w+)\.(\w+)\.json$/);
  return m ? { provider: m[1]!, reasoning: m[2]!, mode: m[3]!, variant: m[4]! } : null;
}

/** All saved runs for one provider and output mode, in ablation order. */
export function loadAblation(dir: string, provider: string, mode: string) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((f) => ({ f, name: parseName(f) }))
    .filter((x) => x.name && x.name.provider === provider && x.name.mode === mode && x.name.variant in ORDER)
    .map((x) => ({ ...x.name!, file: join(dir, x.f), saved: loadSaved<Saved>(join(dir, x.f)) }))
    .sort((a, b) => {
      const order = Object.keys(ORDER);
      return order.indexOf(a.variant) - order.indexOf(b.variant) || a.reasoning.localeCompare(b.reasoning);
    });
}

export function printAblation(rows: ReturnType<typeof loadAblation>, dir: string, instructions: ReturnType<typeof loadAblation> = []) {
  if (!rows.length) {
    console.log(paint("yellow", `  No saved runs in ${shortPath(dir)} for this provider and mode.`));
    return;
  }
  console.log(paint("bold", "Prompt variants") + paint("dim", `  ·  each adds one technique to the previous one; the last is the production prompt`));
  console.log();
  printTable(
    [
      { head: "Variant" },
      { head: "Adds" },
      { head: "Reasoning" },
      { head: "Pass / run", align: "r" },
      { head: "Valid", align: "r" },
      { head: "Field acc.", align: "r" },
      { head: "Median", align: "r" },
      { head: "Cost / run", align: "r" },
    ],
    rows.map((r) => {
      const runs = r.saved.runs.map((x) => x.summary);
      const last = runs[runs.length - 1]!;
      const info = ORDER[r.variant]!;
      const passes = runs.map((s) => `${s.pass}`).join(", ") + `/${last.total}`;
      const perfect = runs.every((s) => s.pass === s.total);
      return [
        info.retired ? [r.variant, "dim"] : r.variant === "production" ? [r.variant, "bold"] : r.variant,
        info.retired ? [`${info.adds} (retired)`, "dim"] : info.adds,
        r.reasoning,
        [passes, perfect ? "green" : passCell(last)[1] as Parameters<typeof paint>[0]],
        String(median(runs.map((s) => s.valid))),
        median(runs.map((s) => s.fieldAccuracy)).toFixed(3),
        formatMs(median(runs.map((s) => s.medianLatencyMs))),
        formatUSD(median(runs.map((s) => s.costUSD))),
      ];
    }),
  );

  if (instructions.length) {
    console.log();
    console.log(paint("bold", "Output mode") + paint("dim", "  ·  same prompt, schema in the prompt only vs enforced by the API"));
    console.log();
    const jsonSchema = new Map(rows.map((r) => [r.variant, r.saved.runs[0]!.summary]));
    printTable(
      [{ head: "Variant" }, { head: "Instructions only", align: "r" }, { head: "json_schema", align: "r" }, { head: "Parse/schema errors (instr.)", align: "r" }],
      instructions.map((r) => {
        const s = r.saved.runs[0]!.summary;
        const j = jsonSchema.get(r.variant);
        return [r.variant, passCell(s), j ? passCell(j) : "–", `${s.parseErrors} / ${s.schemaErrors}`];
      }),
    );
  }
}

/**
 * Per-field results of one saved run set: how many valid tickets got each field wrong, per run.
 * Overall field accuracy hides which field slipped; this shows it.
 */
export function printFields(saved: Saved) {
  const runs = saved.runs.map((r) => r.summary).filter((s) => s.fieldErrors);
  if (!runs.length) return;
  console.log();
  console.log(paint("bold", "Per field") + paint("dim", `  ·  ${saved.variant} prompt, reasoning ${saved.reasoningEffort ?? "?"}: wrong values among valid tickets, per run`));
  console.log();
  const fields = Object.keys(runs[0]!.fieldErrors!);
  printTable(
    [{ head: "Field" }, { head: runs.length > 1 ? "Wrong per run" : "Wrong", align: "r" }, { head: "Accuracy", align: "r" }],
    fields.map((f) => {
      const wrong = runs.map((s) => s.fieldErrors![f] ?? 0);
      const accuracy = 1 - sum(wrong) / sum(runs.map((s) => s.valid || 1));
      return [f, [wrong.join(", "), sum(wrong) ? "red" : "green"], [accuracy.toFixed(3), accuracy === 1 ? "green" : accuracy >= 0.95 ? "yellow" : "red"]];
    }),
  );
}

/**
 * The regression gate: mean pass rate and mean field accuracy over the runs, against thresholds.
 * Prints one line per check and returns whether all passed.
 */
export function checkGate(variant: string, runs: Pick<Summary, "pass" | "total" | "fieldAccuracy">[], gate: { pass?: number; fieldAccuracy?: number }): boolean {
  const meanPass = sum(runs.map((s) => s.pass / s.total)) / runs.length;
  const meanAccuracy = sum(runs.map((s) => s.fieldAccuracy)) / runs.length;
  const checks: [string, number, number | undefined][] = [
    ["pass rate", meanPass, gate.pass],
    ["field accuracy", meanAccuracy, gate.fieldAccuracy],
  ];
  console.log();
  let ok = true;
  for (const [name, value, min] of checks) {
    if (min === undefined) continue;
    const pass = value >= min;
    ok &&= pass;
    console.log(`  ${pass ? paint("green", "✓ gate") : paint("red", "✗ gate")}  ${variant} ${name} ${value.toFixed(3)} ${pass ? "≥" : "<"} ${min}${paint("dim", `  (mean of ${runs.length} run${runs.length === 1 ? "" : "s"})`)}`);
  }
  return ok;
}

/** The production run to headline: best mean pass rate, then the most runs. */
export function bestProduction(rows: ReturnType<typeof loadAblation>) {
  const meanPass = (r: (typeof rows)[number]) => sum(r.saved.runs.map((x) => x.summary.pass)) / r.saved.runs.length;
  return [...rows.filter((r) => r.variant === "production")].sort((a, b) => meanPass(b) - meanPass(a) || b.saved.runs.length - a.saved.runs.length)[0];
}

export function printReport(rows: ReturnType<typeof loadAblation>, file: string | undefined, instructions: ReturnType<typeof loadAblation> = []) {
  const best = bestProduction(rows);
  const naive = rows.find((r) => r.variant === "naive");
  const lines: [string, string][] = [];
  if (naive) lines.push(["Naive prompt", `${passCell(naive.saved.runs[0]!.summary)[0]} pass${paint("dim", `  ·  ${naive.saved.runs[0]!.summary.valid} valid`)}`]);
  if (best) {
    const runs = best.saved.runs.map((x) => x.summary);
    const perfect = runs.every((s) => s.pass === s.total);
    const passes = runs.map((s) => s.pass);
    const spread = runs.length > 1 ? ` · mean ${(sum(passes) / runs.length).toFixed(1)}, range ${Math.min(...passes)}–${Math.max(...passes)}` : "";
    lines.push([
      "Production",
      `${paint(perfect ? "green" : "yellow", runs.map((s) => `${s.pass}/${s.total}`).join(", "))}${paint("dim", `  ·  reasoning ${best.reasoning} · ${runs.length} run${runs.length === 1 ? "" : "s"}${spread}`)}`,
    ]);
    lines.push(["Latency", `median ${formatMs(median(runs.map((s) => s.medianLatencyMs)))} per message`]);
    const cost = median(runs.map((s) => s.costUSD));
    lines.push(["Cost", cost ? `${formatUSD(cost)} per pass over ${runs[0]!.total} messages ≈ ${formatUSD((cost / runs[0]!.total) * 1000)} per 1,000` : `$0${paint("dim", "  (local inference)")}`]);
    lines.push(["Model", modelName(best.saved.provider).replace(/ \(reasoning \w+\)$/, "")]);
  }
  if (instructions.length) {
    const failing = instructions.reduce((n, r) => n + r.saved.runs[0]!.summary.parseErrors + r.saved.runs[0]!.summary.schemaErrors, 0);
    const total = sum(instructions.map((r) => r.saved.runs[0]!.summary.total));
    lines.push(["Instructions", `${failing}/${total} outputs failed to parse or match the schema without json_schema`]);
  }
  if (file) lines.push(["Saved", paint("dim", shortPath(file))]);
  printSummary(lines);
}
