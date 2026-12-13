import { MarkdownStream } from "../../src/cli/markdown.ts";
import { median } from "../shared.ts";
import { formatMs, formatUSD, mark, paint, printHeader as header, printTable, progressPrefix, SEPARATOR, shortPath, sum, textWidth, wrapText, type Cell, type Style } from "../terminal.ts";
import { CATEGORIES } from "./scenarios.ts";
import { comparePassRates, passCurve, passK, type Tally } from "./stats.ts";

/**
 * Terminal output for the tool-calling eval: a live line per scenario while trials run; then the
 * report, which opens with what was found (sentences derived from the numbers), prints the
 * scenarios and what is checked, then the evidence. --answers adds each scenario in full.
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
  /** Saved since categories; older files get it from the scenarios. */
  category?: string;
  question: string;
  history?: { role: string; content: string }[];
  expected?: string;
  expectedCalls?: string[];
  maxSteps?: number;
  trials: Trial[];
}

export interface Report {
  date?: string;
  provider: string;
  judge?: string;
  trials: number;
  /** Trials in flight at once; latency is measured under this load. */
  concurrency?: number;
  hostedSpendUSD?: number;
  scenarios: ScenarioResult[];
}

/** Older result files hold one run per scenario as `rows`; read them as one trial each. */
export function fromSaved(saved: Report | { date?: string; provider: string; rows: (Trial & { id: string; question: string })[] }): Report {
  if ("scenarios" in saved) return saved;
  return { date: saved.date, provider: saved.provider, trials: 1, scenarios: saved.rows.map(({ id, question, ...trial }) => ({ id, question, trials: [trial] })) };
}

const modelName = (described: string) => described.replace(/^\w+:/, "");
const pct = (x: number) => `${Math.round(x * 100)}%`;
const points = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(Math.round(x * 100))}`;
const dated = (date?: string) => (date ? `${date.slice(0, 16).replace("T", " ")} UTC` : "");
const trim = (text: string, max = 110) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const heading = (title: string, detail = "") => {
  console.log();
  console.log(paint("bold", title) + (detail ? paint("dim", `  ·  ${detail}`) : ""));
};
const printNote = (text: string) => wrapText(text, "  ", Infinity, textWidth()).forEach((l) => console.log(paint("dim", l)));
/** Label/value lines, the value wrapped so continuation lines stay under it. */
function printLines(lines: [string, string][]) {
  const width = Math.max(...lines.map(([l]) => l.length)) + 2;
  for (const [label, text] of lines) {
    wrapText(text, "", Infinity, textWidth() - width - 2).forEach((x, i) => console.log(`  ${i ? " ".repeat(width) : paint("bold", label.padEnd(width))}${x}`));
  }
}
const callText = (c: ToolCall) => {
  const args = c.args && typeof c.args === "object" ? Object.values(c.args).filter((v) => v !== null).join(", ") : String(c.args ?? "");
  return `${c.name}(${args})`;
};
const passes = (s: ScenarioResult) => s.trials.filter((t) => t.pass).length;
const allPass = (s: ScenarioResult) => passes(s) === s.trials.length;
const categoryOf = (s: ScenarioResult) => s.category ?? "other";
const categoriesIn = (scenarios: ScenarioResult[]) => {
  const known = Object.keys(CATEGORIES).filter((c) => scenarios.some((s) => categoryOf(s) === c));
  return [...known, ...new Set(scenarios.map(categoryOf).filter((c) => !known.includes(c)))];
};
export const tallies = (scenarios: ScenarioResult[]): Tally[] => scenarios.map((s) => ({ id: s.id, category: categoryOf(s), passed: passes(s), trials: s.trials.length }));
const estimateText = (e: { value: number; interval: [number, number] }) => `${pct(e.value)} ${paint("dim", `(${pct(e.interval[0])}–${pct(e.interval[1])})`)}`;
const shareStyle = (x: number): Style => (x >= 0.95 ? "green" : x >= 0.7 ? "yellow" : "red");

export function printHeader(provider: string, scenarios: number, trials: number, judge?: string, concurrency?: number) {
  header("Tool calling", `${scenarios} scenarios × ${trials} trial${trials === 1 ? "" : "s"}${concurrency && concurrency > 1 ? `, ${concurrency} at a time` : ""}`, [
    ["model", "cyan", modelName(provider)],
    ["tools", "magenta", `get_weather(place, country), get_time(place, country)${paint("dim", "  local functions, sample data")}`],
    ["check", "green", `exact values in code; pass^k: the chance that k runs of a scenario all pass`],
    ...(judge ? [["judge", "yellow", `${modelName(judge)}${paint("dim", "  answer check, only when the grounding rules cannot confirm an answer")}`] as [string, "yellow", string]] : []),
  ]);
}

/** The live line while a scenario's trials run: one mark per finished trial, dots for the rest. */
export function liveLine(i: number, n: number, id: string, done: (boolean | undefined)[]) {
  return `${progressPrefix(i, n, id, 20)}${done.map((p) => (p === undefined ? paint("dim", "·") : mark(p))).join("")}`;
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

/** The line left behind once a scenario is done: trial marks, and the first failure if any. */
export function printScenario(i: number, n: number, s: ScenarioResult) {
  const k = s.trials.length;
  const verdict = allPass(s) ? paint("green", `${k}/${k}`) : paint(passes(s) ? "yellow" : "red", `${passes(s)}/${k}`);
  const marks = s.trials.map((t) => mark(t.pass)).join("");
  const failed = s.trials.find((t) => !t.pass);
  console.log(
    `${progressPrefix(i, n, s.id, 20)}${marks} ${verdict}  ${paint("dim", `${categoryOf(s).padEnd(14)} median ${median(s.trials.map((t) => t.steps))} steps · ${formatMs(median(s.trials.map((t) => t.latencyMs)))}`)}` +
      (failed ? paint("red", `  ${trim(failed.failure ?? "failed", 60)}`) : ""),
  );
}

/** What the eval asks: every scenario by category, with earlier turns, the question and what is checked. */
export function printTestData(scenarios: ScenarioResult[]) {
  for (const c of categoriesIn(scenarios)) {
    const group = scenarios.filter((s) => categoryOf(s) === c);
    heading(`The scenarios: ${c}`, CATEGORIES[c as keyof typeof CATEGORIES] ?? "");
    for (const s of group) {
      console.log();
      console.log(`  ${paint("bold", s.id)}${s.maxSteps ? paint("yellow", `  (tool steps capped at ${s.maxSteps})`) : ""}`);
      for (const t of s.history ?? []) for (const line of wrapText(`${t.role}: ${t.content}`, "      ")) console.log(paint("dim", line));
      for (const line of wrapText(s.question, "      ")) console.log(line);
      if (s.expected) for (const line of wrapText(`checked: ${s.expected}`, "      ")) console.log(paint("dim", line));
    }
  }
}

/**
 * The report: what was found, then `middle` (the test data, unless --brief), then the evidence
 * (by category, per scenario, the path taken) and, when a result for the other provider is given,
 * a paired comparison on the scenarios both ran.
 */
export function printReport(report: Report, file?: string, middle?: () => void, other?: Report) {
  const { scenarios } = report;
  const trials = scenarios.flatMap((s) => s.trials);
  const k = report.trials;
  const t = tallies(scenarios);
  const pass1 = passK(t, 1);
  const passAll = passK(t, k);
  const cats = categoriesIn(scenarios);

  // ── what we found ──
  heading("What we found", `${modelName(report.provider)}, ${scenarios.length} scenarios × ${k} trial${k === 1 ? "" : "s"}${report.date ? `  ·  ${dated(report.date)}` : ""}`);
  const lines: [string, string][] = [];
  lines.push(["pass^1", `${estimateText(pass1)} of runs pass ${paint("dim", `(${trials.filter((x) => x.pass).length} of ${trials.length}; interval over scenarios)`)}`]);
  if (k > 1) {
    const curve = passCurve(t);
    lines.push([
      `pass^${k}`,
      `${estimateText(passAll)}: ${scenarios.filter(allPass).length} of ${scenarios.length} scenarios passed all ${k} trials` +
        (curve.length > 2 ? paint("dim", `  ·  pass^k for k = 1…${curve.length}: ${curve.map(pct).join(", ")}`) : ""),
    ]);
  }
  const weak = cats
    .map((c) => ({ c, e: passK(t.filter((x) => x.category === c), k) }))
    .filter((x) => x.e.value < 1)
    .sort((a, b) => a.e.value - b.e.value);
  const others = cats.length > weak.length ? "; every other category passed every trial" : "";
  lines.push(["By category", weak.length ? `weakest: ${weak.map((x) => `${x.c} ${pct(x.e.value)}`).join(", ")} ${paint("dim", `(pass^${k})${others}`)}` : `every category passed every trial`]);
  const failing = scenarios.filter((s) => !allPass(s));
  if (failing.length) {
    const reasons = failing.map((s) => {
      const counts = new Map<string, number>();
      for (const x of s.trials) if (!x.pass) counts.set(x.failure ?? "failed", (counts.get(x.failure ?? "failed") ?? 0) + 1);
      const [reason, n] = [...counts].sort((a, b) => b[1] - a[1])[0]!;
      return `${s.id} ${passes(s)}/${s.trials.length} (${reason}${n < s.trials.length - passes(s) ? ", and others" : ""})`;
    });
    lines.push(["Failures", reasons.join(paint("dim", " · "))]);
  }
  const flaky = scenarios.filter((s) => passes(s) > 0 && !allPass(s));
  if (k > 1) lines.push(["Consistency", flaky.length ? `${flaky.length} scenario${flaky.length === 1 ? "" : "s"} passed some trials and failed others: ${flaky.map((s) => s.id).join(", ")}` : "every scenario gave the same verdict in every trial"]);
  const extra = sum(trials.map((x) => x.extraCalls ?? 0));
  const errors = sum(trials.map((x) => x.toolCalls.filter((c) => c.error).length));
  lines.push([
    "Path",
    `${sum(trials.map((x) => x.toolCalls.length))} tool calls, ${extra} beyond what the scenario needs, ${errors} returned an error${paint("dim", `  ·  median ${median(trials.map((x) => x.steps))} model steps per question`)}`,
  ]);
  const checked = trials.filter((x) => x.checkedBy);
  const llm = checked.filter((x) => x.checkedBy === "llm").length;
  const withheld = trials.filter((x) => x.stopReason === "unverified").length;
  if (checked.length) {
    lines.push([
      "Answer check",
      `${checked.length - llm} of ${checked.length} answers confirmed by the grounding rules, ${llm} needed the LLM check` +
        (withheld ? paint("yellow", `; ${withheld} answer${withheld === 1 ? " was" : "s were"} withheld as unverified`) : "") +
        (report.judge ? paint("dim", `  ·  judge ${modelName(report.judge)}`) : ""),
    ]);
  }
  const capped = trials.filter((x) => x.stopReason === "max_steps").length;
  if (capped) lines.push(["Step cap", `${capped} run${capped === 1 ? "" : "s"} hit the tool-step cap and answered from what they had`]);
  const cost = sum(trials.map((x) => x.costUSD));
  const tokens = trials.map((x) => (x.inputTokens ?? 0) + (x.outputTokens ?? 0));
  lines.push([
    "Speed and cost",
    `median ${formatMs(median(trials.map((x) => x.latencyMs)))} per question${report.concurrency && report.concurrency > 1 ? paint("dim", ` (${report.concurrency} trials in parallel)`) : ""}` +
      (tokens.some(Boolean) ? `, ${median(tokens).toLocaleString("en-US")} tokens` : "") +
      `; ${formatUSD(cost)} for ${trials.length} runs${cost ? ` ≈ ${formatUSD((cost / trials.length) * 1000)} per 1,000 questions` : paint("dim", " (local inference)")}`,
  ]);
  if (other) {
    const local = report.provider.startsWith("local") ? report : other;
    const hosted = local === report ? other : report;
    const c = comparePassRates(tallies(local.scenarios), tallies(hosted.scenarios));
    if (c) {
      const verdict = c.clear ? paint(c.meanDiff > 0 ? "cyan" : "green", `a clear lead for ${c.meanDiff > 0 ? "hosted" : "local"}`) : paint("dim", "within noise");
      lines.push([
        "Local vs hosted",
        `on the ${c.n} scenarios both ran, hosted's pass rate is ${points(c.meanDiff)} points ${paint("dim", `(${points(c.interval[0])} to ${points(c.interval[1])})`)}, better on ${c.better} and worse on ${c.worse}: ${verdict}` +
          paint("dim", `  ·  ${modelName(local.provider)} ${local.trials} trials vs ${modelName(hosted.provider)} ${hosted.trials}${hosted.date ? `, ${hosted.date.slice(0, 10)}` : ""}`),
      ]);
    }
  }
  printLines(lines);
  middle?.();

  // ── by category ──
  heading("By category", `95% interval over scenarios`);
  const catRow = (label: Cell, group: Tally[]): Cell[] => {
    const p1 = passK(group, 1);
    const pk = passK(group, k);
    return [
      label,
      String(group.length),
      `${sum(group.map((x) => x.passed))}/${sum(group.map((x) => x.trials))}`,
      [pct(p1.value), shareStyle(p1.value)],
      [`${pct(p1.interval[0])}–${pct(p1.interval[1])}`, "dim"],
      ...(k > 1 ? [[pct(pk.value), shareStyle(pk.value)] as Cell, [`${pct(pk.interval[0])}–${pct(pk.interval[1])}`, "dim"] as Cell] : []),
    ];
  };
  printTable(
    [
      { head: "Category" },
      { head: "Scenarios", align: "r" },
      { head: "Runs passed", align: "r" },
      { head: "pass^1", align: "r" },
      { head: "95%", align: "r" },
      ...(k > 1 ? [{ head: `pass^${k}`, align: "r" as const }, { head: "95%", align: "r" as const }] : []),
    ],
    [...cats.map((c) => catRow(c, t.filter((x) => x.category === c))), SEPARATOR, catRow(["All", "bold"], t)],
  );
  printNote(
    `${k > 1 ? `pass^1 is the share of runs that passed; pass^${k} the share of scenarios that passed all ${k} trials. ` : ""}With 2–5 scenarios per category the intervals are wide: they show how little a single category's number can carry.`,
  );

  // ── per scenario ──
  heading("Per scenario", "medians over trials, except where summed");
  const rows: Cell[][] = [];
  for (const [ci, c] of cats.entries()) {
    if (ci) rows.push(SEPARATOR);
    for (const s of scenarios.filter((x) => categoryOf(x) === c)) {
      rows.push([
        s.id,
        s.trials.map((x) => mark(x.pass)).join(""),
        [`${passes(s)}/${s.trials.length}`, allPass(s) ? "green" : passes(s) ? "yellow" : "red"],
        String(median(s.trials.map((x) => x.toolCalls.length))),
        String(sum(s.trials.map((x) => x.extraCalls ?? 0))),
        String(sum(s.trials.map((x) => x.toolCalls.filter((tc) => tc.error).length))),
        String(median(s.trials.map((x) => x.steps))),
        String(s.trials.filter((x) => x.checkedBy === "llm").length),
        formatMs(median(s.trials.map((x) => x.latencyMs))),
        formatUSD(sum(s.trials.map((x) => x.costUSD))),
      ]);
    }
  }
  printTable(
    [
      { head: "Scenario" },
      { head: "Trials" },
      { head: "Passed", align: "r" },
      { head: "Calls", align: "r" },
      { head: "Extra Σ", align: "r" },
      { head: "Tool errors Σ", align: "r" },
      { head: "Steps", align: "r" },
      { head: "LLM checks Σ", align: "r" },
      { head: "Latency", align: "r" },
      { head: "Cost Σ", align: "r" },
    ],
    rows,
  );
  printNote("Extra: calls beyond the ones the scenario needs (a repeat or an unneeded tool). Tool errors: calls the tool rejected (an unknown place is expected in the error scenarios). LLM checks: answers the grounding rules could not confirm, so the LLM answer check decided.");

  // ── local vs hosted, per scenario ──
  if (other) {
    const local = report.provider.startsWith("local") ? report : other;
    const hosted = local === report ? other : report;
    const shared = local.scenarios.filter((s) => hosted.scenarios.some((h) => h.id === s.id));
    if (shared.length) {
      heading("Local vs hosted", `the scenarios both runs have  ·  ${modelName(local.provider)} vs ${modelName(hosted.provider)}`);
      printTable(
        [{ head: "Scenario" }, { head: "local" }, { head: "hosted" }],
        shared.map((s) => {
          const h = hosted.scenarios.find((x) => x.id === s.id)!;
          return [s.id, `${s.trials.map((x) => mark(x.pass)).join("")} ${passes(s)}/${s.trials.length}`, `${h.trials.map((x) => mark(x.pass)).join("")} ${passes(h)}/${h.trials.length}`];
        }),
      );
      if (hosted.trials !== local.trials) printNote(`The two runs have different numbers of trials (${local.trials} vs ${hosted.trials}); the comparison uses each scenario's pass rate.`);
    }
  }

  console.log();
  console.log(
    paint(
      "dim",
      `  model ${modelName(report.provider)}${report.judge ? `  ·  judge ${modelName(report.judge)}` : ""}${report.hostedSpendUSD ? `  ·  hosted spend $${report.hostedSpendUSD.toFixed(4)}` : ""}` +
        `${file ? `  ·  ${shortPath(file)}` : ""}  ·  --answers shows every scenario in full`,
    ),
  );
  console.log();
}
