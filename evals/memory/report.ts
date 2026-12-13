import { formatMs, formatUSD, mark, note, paint, printHeader, printSection, printSummary, printTable, SEPARATOR, shortPath, sum, type Cell, type Style } from "../terminal.ts";

/**
 * Terminal output for the memory evals: progress while they run and the final report, which
 * --report rebuilds from a saved result alone. Fields are optional because older result files
 * may lack some of them; anything missing prints as "–".
 */

export interface MemorySummary {
  score: number;
  maxScore: number;
  fullyCorrect: number;
  medianLatencyMs: number;
  tokensIn: number;
  tokensOut: number;
  lastPromptTokens: number;
  answerCostUSD: number;
  memoryCostUSD: number;
  memoryCalls: number;
  setupCostUSD?: number;
  errors?: number;
}

export interface MemoryReport {
  date?: string;
  provider: string;
  judge?: string;
  limits?: { windowTurns: number; tokenLimit: number; summaryTokenLimit?: number };
  results: { mode: string; summary: MemorySummary; answers?: { id: string; score: number }[] }[];
}

export interface FactsReport {
  date?: string;
  provider: string;
  judge?: string;
  facts: { key: string; value: string }[];
  expected: { about: string; found: boolean }[];
  forbidden: { about: string; violations: string[] }[];
  answers: {
    id: string;
    factsShouldApply: boolean;
    withoutFacts?: { score: number; promptTokens?: number };
    withFacts?: { score: number; promptTokens?: number };
  }[];
}

export const MODE_LABEL: Record<string, string> = { none: "no memory", full: "full history", summary: "summary memory" };
const MODE_STYLE: Record<string, Style> = { none: "red", full: "cyan", summary: "green" };
const modeLabel = (mode: string) => MODE_LABEL[mode] ?? mode;
const modelName = (described?: string) => (described ?? "–").replace(/^\w+:/, "");
const dash = (x: number | undefined, f: (n: number) => string = String) => (x === undefined || Number.isNaN(x) ? "–" : f(x));
const dated = (date?: string) => (date ? `  ·  ${date.slice(0, 16).replace("T", " ")} UTC` : "");

/** 0–2 grade, coloured: 2 green, 1 yellow, 0 red. */
export const scoreCell = (score: number | undefined): [string, Style] =>
  score === undefined ? ["–", "dim"] : [String(score), score === 2 ? "green" : score === 1 ? "yellow" : "red"];

function judgeLine(judge?: string): [string, Style, string] {
  return ["judge", "magenta", judge ? `${modelName(judge)}${paint("dim", "  grades each answer 0–2 against a reference")}` : paint("dim", "–")];
}
function warnSelfJudging(provider: string, judge?: string) {
  if (judge && modelName(judge).split(" ")[0] === modelName(provider).split(" ")[0]) {
    note("the judge is the model being tested, grading its own answers; JUDGE_PROVIDER=hosted (or --judge hosted) is independent");
    console.log();
  }
}

export function printMemoryHeader(r: Pick<MemoryReport, "provider" | "judge" | "limits">, followUps: number, modes: string[]) {
  const limits = r.limits ? `window ${r.limits.windowTurns} turns · token limit ${r.limits.tokenLimit}${r.limits.summaryTokenLimit ? ` · summary ≤ ${r.limits.summaryTokenLimit} tokens` : ""}` : "–";
  printHeader("Chat memory", `${followUps} follow-up questions per mode`, [
    ["model", "cyan", modelName(r.provider)],
    judgeLine(r.judge),
    ["memory", "green", limits],
    ["modes", "yellow", modes.map(modeLabel).join(" · ")],
  ]);
  warnSelfJudging(r.provider, r.judge);
}

/** The line left behind once a follow-up is answered and graded. */
export function followUpLine(prefix: string, score: number, promptTokens: number, completionTokens: number, latencyMs: number) {
  const [s, style] = scoreCell(score);
  return `${prefix}score ${paint(style, s)}/2   in ${String(promptTokens).padStart(5)}  out ${String(completionTokens).padStart(4)}   ${paint("dim", formatMs(latencyMs).padStart(7))}`;
}

export function printMemoryReport(report: MemoryReport, file?: string) {
  const { results } = report;
  printSection("Results", `${report.results.map((r) => modeLabel(r.mode)).join(" vs ")}${dated(report.date)}`);
  printTable(
    [
      { head: "Mode" },
      { head: "Score", align: "r" },
      { head: "Fully correct", align: "r" },
      { head: "Median latency", align: "r" },
      { head: "Tokens in", align: "r" },
      { head: "Out", align: "r" },
      { head: "Last prompt", align: "r" },
      { head: "Answers $", align: "r" },
      { head: "Memory $ (calls)", align: "r" },
    ],
    results.map(({ mode, summary: s }): Cell[] => {
      const n = s.maxScore ? s.maxScore / 2 : (report.results[0]?.answers?.length ?? 0);
      return [
        [modeLabel(mode), MODE_STYLE[mode] ?? "reset"],
        [`${dash(s.score)}/${dash(s.maxScore)}`, "bold"],
        `${dash(s.fullyCorrect)}/${n || "–"}`,
        dash(s.medianLatencyMs, formatMs),
        dash(s.tokensIn, (x) => x.toLocaleString("en-US")),
        dash(s.tokensOut, (x) => x.toLocaleString("en-US")),
        dash(s.lastPromptTokens, (x) => x.toLocaleString("en-US")),
        dash(s.answerCostUSD, formatUSD),
        s.memoryCalls ? `${formatUSD(s.memoryCostUSD ?? 0)} (${s.memoryCalls})` : "–",
      ];
    }),
  );
  console.log(paint("dim", "  Score: sum of 0–2 grades. Tokens and cost cover the follow-ups only; memory $ is summarization during them."));

  // Per question: where memory made the difference.
  const withAnswers = results.filter((r) => r.answers?.length);
  if (withAnswers.length) {
    printSection("Per follow-up", "grade 0–2");
    const ids = withAnswers[0]!.answers!.map((a) => a.id);
    printTable(
      [{ head: "Follow-up" }, ...withAnswers.map((r) => ({ head: modeLabel(r.mode), align: "r" as const }))],
      ids.map((id) => [id, ...withAnswers.map((r) => scoreCell(r.answers!.find((a) => a.id === id)?.score))]),
    );
  }

  const by = (mode: string) => results.find((r) => r.mode === mode)?.summary;
  const best = [...results].sort((a, b) => b.summary.score - a.summary.score)[0];
  const full = by("full");
  const summary = by("summary");
  const lines: [string, string][] = [];
  if (best) lines.push(["Quality", results.map((r) => `${paint(MODE_STYLE[r.mode] ?? "reset", modeLabel(r.mode))} ${r.summary.score}/${r.summary.maxScore}`).join(" · ") + paint("dim", `  (best: ${modeLabel(best.mode)})`)]);
  if (full && summary) {
    lines.push([
      "Prompt size",
      `last follow-up ${full.lastPromptTokens.toLocaleString("en-US")} tokens with full history vs ${summary.lastPromptTokens.toLocaleString("en-US")} with summary` +
        paint("dim", `  (${(full.lastPromptTokens / Math.max(summary.lastPromptTokens, 1)).toFixed(1)}× smaller)`),
    ]);
    lines.push(["Latency", results.map((r) => `${modeLabel(r.mode)} ${formatMs(r.summary.medianLatencyMs)}`).join(" · ") + paint("dim", "  (median)")]);
    const cost = (s: MemorySummary) => s.answerCostUSD + (s.memoryCostUSD ?? 0);
    lines.push([
      "Cost",
      sum(results.map((r) => cost(r.summary))) === 0
        ? `$0 in every mode${paint("dim", "  (local model, no per-token cost)")}`
        : results.map((r) => `${modeLabel(r.mode)} ${formatUSD(cost(r.summary))}`).join(" · ") + paint("dim", "  (answers + summarization)"),
    ]);
  }
  const errors = sum(results.map((r) => r.summary.errors ?? 0));
  if (errors) lines.push(["Errors", paint("red", `${errors} memory errors during the run`)]);
  if (file) lines.push(["Saved", paint("dim", shortPath(file))]);
  printSummary(lines);
}

export function printFactsHeader(r: Pick<FactsReport, "provider" | "judge">, firstTurns: number, questions: number) {
  printHeader("Long-term facts", `${firstTurns} turns in session 1, then ${questions} questions in a new session`, [
    ["model", "cyan", modelName(r.provider)],
    judgeLine(r.judge),
  ]);
  warnSelfJudging(r.provider, r.judge);
}

/** What session 1 stored, and the checks on it. */
export function printFactsStored(r: Pick<FactsReport, "facts" | "expected" | "forbidden">) {
  printSection("Stored after session 1", `${r.facts.length} facts`);
  for (const f of r.facts) console.log(`  ${paint("dim", f.key.padEnd(28))} ${f.value}`);
  console.log();
  for (const e of r.expected) console.log(`  ${mark(e.found)} remembered ${e.about}`);
  for (const f of r.forbidden) console.log(`  ${mark(!f.violations.length)} did not store ${f.about}${f.violations.length ? paint("red", `: ${f.violations.join("; ")}`) : ""}`);
}

export function factsLine(prefix: string, without: number, withFacts: number) {
  const [a, as] = scoreCell(without);
  const [b, bs] = scoreCell(withFacts);
  return `${prefix}without facts ${paint(as, a)}   with facts ${paint(bs, b)}`;
}

export function printFactsReport(report: FactsReport, file?: string, { stored = true } = {}) {
  if (stored) printFactsStored(report);
  printSection("Session 2: same question, with and without facts", `grade 0–2${dated(report.date)}`);
  const rows = report.answers;
  const total = (pick: (a: FactsReport["answers"][number]) => number | undefined, subset = rows) => sum(subset.map((a) => pick(a) ?? 0));
  printTable(
    [{ head: "Question" }, { head: "Facts apply?" }, { head: "Without", align: "r" }, { head: "With", align: "r" }, { head: "Prompt tokens", align: "r" }],
    [
      ...rows.map((a): Cell[] => [
        a.id,
        a.factsShouldApply ? "yes" : ["no", "dim"],
        scoreCell(a.withoutFacts?.score),
        scoreCell(a.withFacts?.score),
        `${dash(a.withoutFacts?.promptTokens)} → ${dash(a.withFacts?.promptTokens)}`,
      ]),
      SEPARATOR,
      [["Total", "bold"], "", [`${total((a) => a.withoutFacts?.score)}/${rows.length * 2}`, "bold"], [`${total((a) => a.withFacts?.score)}/${rows.length * 2}`, "bold"], ""],
    ],
  );

  const apply = rows.filter((a) => a.factsShouldApply);
  const notApply = rows.filter((a) => !a.factsShouldApply);
  const pair = (subset: typeof rows) => `${total((a) => a.withoutFacts?.score, subset)} → ${total((a) => a.withFacts?.score, subset)} of ${subset.length * 2}`;
  const remembered = report.expected.filter((e) => e.found).length;
  const leaked = report.forbidden.filter((f) => f.violations.length).length;
  const lines: [string, string][] = [
    ["Remembered", `${remembered}/${report.expected.length} expected facts` + (remembered < report.expected.length ? paint("dim", `  (missed: ${report.expected.filter((e) => !e.found).map((e) => e.about).join(", ")})`) : "")],
    ["Not stored", leaked ? paint("red", `${leaked}/${report.forbidden.length} things that must not be stored were stored`) : `${report.forbidden.length}/${report.forbidden.length} things that must not be stored were left out`],
  ];
  if (apply.length) lines.push(["Facts apply", `${pair(apply)}  ${paint("dim", "(without → with facts)")}`]);
  if (notApply.length) lines.push(["Don't apply", `${pair(notApply)}  ${paint("dim", "(facts should neither help nor hurt here)")}`]);
  if (file) lines.push(["Saved", paint("dim", shortPath(file))]);
  printSummary(lines);
}
