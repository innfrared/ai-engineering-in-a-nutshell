import { MarkdownStream } from "../../src/cli/markdown.ts";
import { median } from "../shared.ts";
import { formatMs, formatUSD, mark, paint, printHeader as header, printSummary, printTable, progressPrefix, shortPath, sum, textWidth, wrapText } from "../terminal.ts";

/**
 * Terminal output for the tool-calling eval: each scenario in full (the question, what a correct
 * run does, the tool calls with their results, the answer, every trial), then a table and summary.
 */

export interface ToolCall {
  name: string;
  args: unknown;
  /** Saved since the per-scenario view; older result files have only the call. */
  result?: unknown;
  error?: string;
}

export interface Trial {
  pass: boolean;
  failure: string | null;
  answer: string;
  stopReason?: string;
  toolCalls: ToolCall[];
  /** Calls beyond the scenario's expected ones. */
  extraCalls?: number;
  steps: number;
  /** What decided the answer check: the grounding rules, the LLM check, or nothing. */
  checkedBy?: "rules" | "llm" | null;
  inputTokens?: number;
  outputTokens?: number;
  costUSD: number;
  latencyMs: number;
}

export interface ScenarioResult {
  id: string;
  question: string;
  history?: { role: string; content: string }[];
  expected?: string;
  trials: Trial[];
}

export interface Report {
  date?: string;
  provider: string;
  judge?: string;
  trials: number;
  scenarios: ScenarioResult[];
}

/** Older result files hold one run per scenario as `rows`; read them as one trial each. */
export function fromSaved(saved: Report | { date?: string; provider: string; rows: (Trial & { id: string; question: string })[] }): Report {
  if ("scenarios" in saved) return saved;
  return { date: saved.date, provider: saved.provider, trials: 1, scenarios: saved.rows.map(({ id, question, ...trial }) => ({ id, question, trials: [trial] })) };
}

const modelName = (described: string) => described.replace(/^\w+:/, "");
const trim = (text: string, max = 110) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const callText = (c: ToolCall) => {
  const args = c.args && typeof c.args === "object" ? Object.values(c.args).filter((v) => v !== null).join(", ") : String(c.args ?? "");
  return `${c.name}(${args})`;
};
const passes = (s: ScenarioResult) => s.trials.filter((t) => t.pass).length;
const allPass = (s: ScenarioResult) => passes(s) === s.trials.length;

export function printHeader(provider: string, scenarios: number, trials: number, judge?: string) {
  header("Tool calling", `${scenarios} scenarios × ${trials} trial${trials === 1 ? "" : "s"}`, [
    ["model", "cyan", modelName(provider)],
    ["tools", "magenta", `get_weather(place, country), get_time(place, country)${paint("dim", "  local functions, sample data")}`],
    ["check", "green", `exact values in code; a scenario passes pass^${trials} only if every trial passes`],
    ...(judge ? [["judge", "yellow", `${modelName(judge)}${paint("dim", "  answer check, only when the grounding rules cannot confirm an answer")}`] as [string, "yellow", string]] : []),
  ]);
}

export interface CardOptions {
  /** Lines shown per answer before it is cut; Infinity shows everything (--full). */
  maxLines: number;
}

const COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
/** Answers are Markdown; render them like the agent CLI does, raw when piped. */
function renderMarkdown(text: string) {
  if (!COLOR) return text.trim();
  const md = new MarkdownStream();
  return (md.write(text.trim()) + md.end()).trimEnd();
}

/** A tool result as `key value` pairs, so it wraps between fields rather than inside a JSON string. */
const fields = (value: unknown) =>
  value && typeof value === "object"
    ? Object.entries(value)
        .map(([k, v]) => `${k} ${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(" · ")
    : JSON.stringify(value);
const trialFacts = (t: Trial) =>
  [
    `${t.steps} step${t.steps === 1 ? "" : "s"}`,
    `${t.toolCalls.length} call${t.toolCalls.length === 1 ? "" : "s"}`,
    t.extraCalls ? paint("yellow", `${t.extraCalls} extra`) : "",
    t.checkedBy ? `checked by ${t.checkedBy === "rules" ? "rules" : "LLM"}` : "",
    t.stopReason && t.stopReason !== "answer" ? paint("yellow", t.stopReason) : "",
    formatMs(t.latencyMs),
    t.costUSD ? formatUSD(t.costUSD) : "",
  ]
    .filter(Boolean)
    .join(" · ");

/**
 * One scenario in full: earlier turns, the question, what a correct run does, then the first
 * trial's tool calls and answer, and one line per trial. A failed trial also shows its answer,
 * unless it matches the one already shown.
 */
export function printCard(i: number, n: number, s: ScenarioResult, opts: CardOptions) {
  const width = textWidth();
  const k = s.trials.length;
  const title = ` ${i}/${n}  ${s.id} `;
  const verdict = ` ${allPass(s) ? "✓" : "✗"} ${passes(s)}/${k} · ${formatMs(median(s.trials.map((t) => t.latencyMs)))} `;
  const style = allPass(s) ? "green" : passes(s) ? "yellow" : "red";
  console.log();
  console.log(paint("dim", "──") + paint("bold", title) + paint("dim", "─".repeat(Math.max(2, width - title.length - verdict.length - 4))) + paint(style, verdict) + paint("dim", "──"));

  const block = (label: string, lines: string[]) => {
    if (!lines.length) return;
    console.log(`  ${paint("bold", label)}`);
    for (const line of lines) console.log(line);
  };
  if (s.history?.length) {
    block(
      "Earlier turns",
      s.history.flatMap((t) => wrapText(t.content, "", Infinity, width - 16).map((line, j) => `    ${j ? " ".repeat(11) : paint("dim", t.role.padEnd(11))}${line}`)),
    );
  }
  block("Question", wrapText(s.question, "    "));
  if (s.expected) block("Expected", wrapText(paint("dim", s.expected), "    "));

  const first = s.trials[0]!;
  console.log();
  console.log(`  ${paint("bold", "Tool calls")}${paint("dim", k > 1 ? "  trial 1" : "")}`);
  if (!first.toolCalls.length) console.log(paint("dim", "    none"));
  for (const c of first.toolCalls) {
    console.log(`    ${paint("magenta", "→")} ${callText(c)}`);
    const outcome = c.error ? paint("red", `error: ${c.error}`) : c.result !== undefined ? paint("dim", fields(c.result)) : "";
    for (const line of outcome ? wrapText(outcome, "      ") : []) console.log(line);
  }

  console.log();
  console.log(`  ${paint("bold", "Answer")}${paint("dim", k > 1 ? "  trial 1" : "")}`);
  for (const line of wrapText(renderMarkdown(first.answer), "    ", opts.maxLines)) console.log(line);

  console.log();
  console.log(`  ${paint("bold", "Trials")}${paint("dim", k > 1 ? `  pass^${k} ${allPass(s) ? "✓" : "✗"}` : "")}`);
  for (const [t, trial] of s.trials.entries()) {
    console.log(`    ${String(t + 1).padStart(String(k).length)} ${mark(trial.pass)}  ${paint("dim", trialFacts(trial))}`);
    if (trial.pass) continue;
    for (const line of wrapText(paint("red", trial.failure ?? "failed"), "       ")) console.log(line);
    if (t > 0 && trial.answer !== first.answer) for (const line of wrapText(paint("dim", renderMarkdown(trial.answer)), "       ", 6)) console.log(line);
  }
}

/** The block left behind once a scenario is done: trial verdicts, a typical run's tool calls, and failures. */
export function printScenario(i: number, n: number, s: ScenarioResult) {
  const k = s.trials.length;
  const verdict = allPass(s) ? paint("green", `${k}/${k}`) : paint(passes(s) ? "yellow" : "red", `${passes(s)}/${k}`);
  const marks = s.trials.map((t) => mark(t.pass)).join("");
  console.log(`${progressPrefix(i, n, s.id, 19)}${marks} ${verdict}  ${paint("dim", `median ${median(s.trials.map((t) => t.steps))} steps · ${formatMs(median(s.trials.map((t) => t.latencyMs)))}`)}`);
  const first = s.trials[0]!;
  for (const c of first.toolCalls) console.log(`      ${paint("magenta", "→")} ${callText(c)}${c.error ? paint("red", `  error: ${trim(c.error, 70)}`) : ""}`);
  if (!first.toolCalls.length) console.log(paint("dim", "      → no tool calls"));
  console.log(paint("dim", `      ${trim(first.answer)}`));
  for (const [t, trial] of s.trials.entries()) if (!trial.pass) console.log(paint("red", `      trial ${t + 1}: ${trim(trial.failure ?? "", 100)}`));
}

export function printReport(report: Report, file?: string) {
  const { scenarios } = report;
  const trials = scenarios.flatMap((s) => s.trials);
  const k = report.trials;
  console.log();
  console.log(paint("bold", "Results") + (report.date ? paint("dim", `  ·  ${report.date.slice(0, 16).replace("T", " ")} UTC`) : ""));
  console.log();
  printTable(
    [
      { head: "Scenario" },
      { head: "Passed", align: "r" },
      { head: `pass^${k}`, align: "r" },
      { head: "Calls", align: "r" },
      { head: "Extra", align: "r" },
      { head: "Tool errors", align: "r" },
      { head: "Steps", align: "r" },
      { head: "LLM checks", align: "r" },
      { head: "Latency", align: "r" },
      { head: "Cost", align: "r" },
    ],
    scenarios.map((s) => [
      s.id,
      [`${passes(s)}/${s.trials.length}`, allPass(s) ? "green" : passes(s) ? "yellow" : "red"],
      allPass(s) ? ["✓", "green"] : ["✗", "red"],
      String(median(s.trials.map((t) => t.toolCalls.length))),
      String(sum(s.trials.map((t) => t.extraCalls ?? 0))),
      String(sum(s.trials.map((t) => t.toolCalls.filter((c) => c.error).length))),
      String(median(s.trials.map((t) => t.steps))),
      String(s.trials.filter((t) => t.checkedBy === "llm").length),
      formatMs(median(s.trials.map((t) => t.latencyMs))),
      formatUSD(sum(s.trials.map((t) => t.costUSD))),
    ]),
  );
  const passRate = trials.filter((t) => t.pass).length / trials.length;
  const consistent = scenarios.filter(allPass).length;
  const cost = sum(trials.map((t) => t.costUSD));
  const tokens = trials.map((t) => (t.inputTokens ?? 0) + (t.outputTokens ?? 0));
  const llmChecks = trials.filter((t) => t.checkedBy === "llm").length;
  const checked = trials.filter((t) => t.checkedBy).length;
  const lines: [string, string][] = [
    ["pass@1", `${paint(passRate === 1 ? "green" : "yellow", `${(passRate * 100).toFixed(0)}%`)} of ${trials.length} runs${paint("dim", `  ·  ${modelName(report.provider)}`)}`],
    [`pass^${k}`, `${paint(consistent === scenarios.length ? "green" : "yellow", `${consistent}/${scenarios.length}`)} scenarios passed every trial`],
    [
      "Path",
      `${sum(trials.map((t) => t.toolCalls.length))} tool calls, ${sum(trials.map((t) => t.extraCalls ?? 0))} extra, ${sum(trials.map((t) => t.toolCalls.filter((c) => c.error).length))} returned an error${paint("dim", `  ·  median ${median(trials.map((t) => t.steps))} model steps per question`)}`,
    ],
    ...(checked ? [["Answer check", `${checked - llmChecks} of ${checked} decided by the grounding rules, ${llmChecks} needed the LLM check${report.judge ? paint("dim", `  ·  judge ${modelName(report.judge)}`) : ""}`] as [string, string]] : []),
    ...(tokens.some(Boolean) ? [["Tokens", `median ${median(tokens)} per question (input + output)`] as [string, string]] : []),
    ["Latency", `median ${formatMs(median(trials.map((t) => t.latencyMs)))} per question`],
    ["Cost", `${formatUSD(cost)} for ${trials.length} runs${cost ? ` ≈ ${formatUSD((cost / trials.length) * 1000)} per 1,000 questions` : paint("dim", "  (local inference)")}`],
  ];
  if (file) lines.push(["Saved", paint("dim", shortPath(file))]);
  printSummary(lines);
}
