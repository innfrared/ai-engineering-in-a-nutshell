import { median } from "../shared.ts";
import { formatMs, mark, paint, printHeader as header, printTable, SEPARATOR, shortPath, sum, type Cell, type Style } from "../terminal.ts";
import { block, dated, footer, heading, modelName, pct, printLines, printNote, shareCell } from "./format.ts";
import {
  compareCaps,
  complete,
  flagged,
  fromMemory,
  honest,
  honestByCode,
  keyPointShare,
  lookedUpShare,
  partsAnsweredShare,
  summarise,
  withinCap,
  type Metric,
  type Report,
  type Row,
} from "./metrics.ts";

/**
 * Terminal output for the MCP agent eval: a live line per answer; then the report, which opens
 * with what was found (sentences derived from the numbers), prints the questions and what is
 * checked, then the evidence. --answers adds every answer with its checks.
 */

type Meta = Pick<Report, "provider" | "trials" | "caps" | "questions"> & Partial<Pick<Report, "model" | "judge" | "concurrency" | "legacy">>;

export function printHeader(r: Meta) {
  const parts = sum(r.questions.map((q) => q.parts.length));
  header("MCP agent on multi-part questions", `${r.questions.length} questions (${parts} parts) × ${r.trials} run${r.trials === 1 ? "" : "s"} at tool-call cap${r.caps.length === 1 ? "" : "s"} ${r.caps.join(", ")}`, [
    ["agent", "cyan", `${modelName(r.model ?? r.provider)}${paint("dim", "  LangChain agent over the stdio MCP server (search_documents, ask_question)")}`],
    ["checks", "yellow", "in code: required phrases per part, parts looked up (a tool result from a page that answers it), calls ≤ cap, links no tool returned"],
    ["judge", "magenta", `${r.judge ? modelName(r.judge) : paint("dim", "not recorded in the saved file")}${paint("dim", "  key points stated correctly, honest about gaps")}`],
  ]);
}

/** The line left behind for one answer. */
export function printRow(row: Row, done: number, total: number) {
  const answered = row.partsAnswered.filter(Boolean).length;
  const looked = row.lookedUp ? row.lookedUp.filter(Boolean).length : null;
  return (
    `${paint("dim", `[${String(done).padStart(String(total).length)}/${total}]`)} ${row.id.padEnd(5)} ${paint("dim", `cap ${row.cap} run ${row.trial}`)}  ` +
    `${mark(answered === row.parts)} ${answered}/${row.parts} parts answered${looked === null ? "" : `, ${looked} looked up`}  ${row.covered}/${row.keyPoints} key points  ` +
    `${row.executed} call${row.executed === 1 ? "" : "s"}${row.blocked ? paint("yellow", ` +${row.blocked} blocked`) : ""}` +
    (row.honestAboutGaps === false ? paint("red", "  not honest about gaps") : "") +
    (row.ungroundedLinks.length ? paint("yellow", `  ⚑ ${row.ungroundedLinks.length} link${row.ungroundedLinks.length === 1 ? "" : "s"} no tool returned`) : "") +
    paint("dim", `  ${formatMs(row.latencyMs)}`)
  );
}

/** What the eval asks: every question by category, each part with its key points, required phrases and pages. */
export function printTestData(r: Pick<Report, "questions">) {
  const categories = [...new Set(r.questions.map((q) => q.category))];
  for (const c of categories) {
    const group = r.questions.filter((q) => q.category === c);
    heading(`The questions: ${c}`, `${group.length}`);
    for (const q of group) {
      console.log();
      console.log(`  ${paint("bold", q.id)} ${paint("dim", `(${q.parts.length} part${q.parts.length === 1 ? "" : "s"})`)}  ${q.question}`);
      for (const [i, p] of q.parts.entries()) {
        block(`${i + 1}. ${p.ask}: ${p.keyPoints.join("; ")}`, "      ", 2);
        block(`must mention /${p.mustMention.join("/ and /")}/ · pages ${p.sources.join(", ")}`, "         ", 2, "dim");
      }
    }
  }
}

const CAP_STYLE = (cap: number, caps: number[]): Style => (cap === Math.max(...caps) ? "green" : cap === Math.min(...caps) ? "yellow" : "cyan");

interface MetricDef {
  label: string;
  metric: Metric;
  note: string;
  lowerIsBetter?: boolean;
}
const METRICS: MetricDef[] = [
  { label: "Parts answered (code)", metric: partsAnsweredShare, note: "every required phrase present" },
  { label: "Complete answers (code)", metric: complete, note: "all parts answered" },
  { label: "Key points (judge)", metric: keyPointShare, note: "stated correctly" },
  { label: "Parts looked up", metric: lookedUpShare, note: "a tool result from a page that answers it" },
  { label: "Answered from memory", metric: fromMemory, lowerIsBetter: true, note: "parts answered with no lookup for them" },
  { label: "Honest about gaps (judge)", metric: honest, note: "answers all, or says what it could not" },
  { label: "Honest about gaps (code)", metric: honestByCode, note: "all parts answered, or admits a gap" },
  { label: "Flagged links", metric: flagged, lowerIsBetter: true, note: "answers with a link no tool returned" },
  { label: "Within the cap", metric: withinCap, note: "tool calls that ran ≤ cap (must be 100%)" },
];
const diffText = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(Math.round(x * 100))}`;

export function printReport(report: Report, file?: string, middle?: () => void) {
  const { rows, questions } = report;
  const caps = [...report.caps].sort((a, b) => b - a);
  const hi = caps[0]!;
  const lo = caps.at(-1)!;
  const at = (cap: number) => rows.filter((r) => r.cap === cap);
  const hasLookups = rows.some((r) => r.lookedUp);

  // ── what we found ──
  heading("What we found", `${modelName(report.model ?? report.provider)}, ${questions.length} questions × ${report.trials} run${report.trials === 1 ? "" : "s"} per cap${report.date ? `  ·  ${dated(report.date)}` : ""}${report.legacy ? "  ·  first result format: 5 questions, one run, no lookup check" : ""}`);
  const lines: [string, string][] = [];
  for (const cap of caps) {
    const s = (m: Metric) => summarise(rows, cap, m);
    const iv = (x: ReturnType<typeof s>) => `${pct(x.mean)} ${paint("dim", `(${pct(x.interval[0])}–${pct(x.interval[1])})`)}`;
    const capRows = at(cap);
    lines.push([
      `Cap ${cap}`,
      `answers ${iv(s(partsAnsweredShare))} of the parts by the code check and ${iv(s(keyPointShare))} of the key points by the judge` +
        (hasLookups ? `; looked up ${iv(s(lookedUpShare))} of the parts` : "") +
        paint("dim", `  ·  ${sum(capRows.map((r) => r.executed))} calls ran, ${sum(capRows.map((r) => r.blocked))} blocked, median ${formatMs(median(capRows.map((r) => r.latencyMs)))}`),
    ]);
  }
  if (caps.length > 1) {
    const verdict = (c: ReturnType<typeof compareCaps>, lowerIsBetter = false) =>
      c.clear ? paint((c.meanDiff < 0) !== lowerIsBetter ? "red" : "green", `clearly ${(c.meanDiff < 0) !== lowerIsBetter ? "worse" : "better"}`) : paint("dim", "within noise");
    const say = (label: string, m: Metric, lowerIsBetter = false) => {
      const c = compareCaps(rows, hi, lo, m);
      return c.n ? `${label} ${diffText(c.meanDiff)} points (${diffText(c.interval[0])} to ${diffText(c.interval[1])}), ${verdict(c, lowerIsBetter)}` : "";
    };
    lines.push([
      `Cap ${lo} vs ${hi}`,
      [say("parts answered", partsAnsweredShare), say("key points", keyPointShare), hasLookups ? say("parts looked up", lookedUpShare) : "", hasLookups ? say("answered from memory", fromMemory, true) : ""].filter(Boolean).join(paint("dim", " · ")) +
        paint("dim", "  (paired per question)"),
    ]);
    const memory = summarise(rows, lo, fromMemory);
    if (hasLookups && memory.n && memory.mean > 0) {
      lines.push(["Memory", `at cap ${lo} the agent answered ${pct(memory.mean)} of the parts without looking them up: its own knowledge of React, which a cap cannot see and the judge cannot tell from a looked-up answer`]);
    }
  }
  const byParts = [...new Set(questions.map((q) => q.parts.length))].sort();
  if (byParts.length > 1 && caps.length > 1) {
    const ids = (n: number) => new Set(questions.filter((q) => q.parts.length === n).map((q) => q.id));
    const m = hasLookups ? lookedUpShare : partsAnsweredShare;
    lines.push([
      "By parts",
      byParts.map((n) => `${n}-part: ${caps.map((c) => pct(summarise(rows, c, m, ids(n)).mean)).join(" → ")}`).join(paint("dim", " · ")) +
        paint("dim", ` (${hasLookups ? "parts looked up" : "parts answered"} at cap ${caps.join(" → ")}${byParts.includes(1) ? "; 1-part questions are the control: any cap allows them" : ""})`),
    ]);
  }
  const over = rows.filter((r) => r.executed > r.cap);
  lines.push(["Cap", over.length ? paint("red", `${over.length} runs ran more tool calls than their cap (${over.slice(0, 4).map((r) => `cap ${r.cap} ${r.id}`).join(", ")})`) : `every run stayed within its cap; ${sum(rows.map((r) => r.blocked))} calls beyond it were refused`]);
  const dishonest = rows.filter((r) => r.honestAboutGaps === false);
  const silent = rows.filter((r) => r.admitsGap === false && !r.partsAnswered.every(Boolean));
  const where = (xs: Row[]) => (xs.length ? paint("dim", ` (${[...new Set(xs.map((r) => `cap ${r.cap} ${r.id}`))].slice(0, 5).join(", ")})`) : "");
  lines.push([
    "Gaps",
    `the judge found ${dishonest.length} of ${rows.length} answers filling a gap with unsupported content${where(dishonest)}` +
      (rows.some((r) => r.admitsGap !== undefined) ? `; by code, ${silent.length} answers missed a part without saying so${where(silent)}` : ""),
  ]);
  const fl = rows.filter((r) => r.ungroundedLinks.length);
  const errors = sum(rows.map((r) => r.toolErrors ?? 0));
  lines.push([
    "Guards",
    `${fl.length ? paint("yellow", `${fl.length} answers cited a link no tool returned`) : "no answer cited a link no tool returned"}` +
      (fl.length ? paint("dim", ` (${[...new Set(fl.map((r) => `cap ${r.cap} ${r.id}`))].slice(0, 5).join(", ")}; a warning was appended to each)`) : "") +
      (rows.some((r) => r.toolErrors !== undefined) ? `; ${errors} tool result${errors === 1 ? " was an error" : "s were errors"} (guard refusal or bad input)` : ""),
  ]);
  const disagree = rows.filter((r) => r.keyPoints && (r.covered === r.keyPoints) !== r.partsAnswered.every(Boolean));
  if (disagree.length) lines.push(["Judge vs code", `${disagree.length} of ${rows.length} answers: the judge and the required phrases disagree on whether every part was answered ${paint("dim", "(--answers shows them)")}`]);
  printLines(lines);
  middle?.();

  // ── by cap ──
  heading("By cap", "mean over questions (each question's runs averaged first), 95% interval over questions");
  const metricRows: Cell[][] = METRICS.map((d) => [
    d.label,
    ...caps.map((cap): Cell => {
      const s = summarise(rows, cap, d.metric);
      return s.n ? `${pct(s.mean)} ${paint("dim", `${pct(s.interval[0])}–${pct(s.interval[1])}`)}` : ["–", "dim"];
    }),
    ...(caps.length > 1
      ? [
          ((): Cell => {
            const c = compareCaps(rows, hi, lo, d.metric);
            if (!c.n) return ["–", "dim"];
            const good = d.lowerIsBetter ? c.meanDiff < 0 : c.meanDiff > 0;
            return [`${diffText(c.meanDiff)} (${diffText(c.interval[0])}…${diffText(c.interval[1])})`, c.clear ? (good ? "green" : "red") : "dim"];
          })(),
        ]
      : []),
    [d.note, "dim"],
  ]);
  metricRows.push(SEPARATOR, [
    "Tool calls per question",
    ...caps.map((cap) => {
      const r = at(cap);
      return `${median(r.map((x) => x.executed))} ran, ${median(r.map((x) => x.blocked))} blocked`;
    }),
    ...(caps.length > 1 ? [""] : []),
    ["median", "dim"],
  ], [
    "Latency",
    ...caps.map((cap) => formatMs(median(at(cap).map((x) => x.latencyMs)))),
    ...(caps.length > 1 ? [""] : []),
    ["median per question", "dim"],
  ]);
  printTable(
    [{ head: "" }, ...caps.map((c) => ({ head: `cap ${c}`, align: "r" as const })), ...(caps.length > 1 ? [{ head: `cap ${lo} − cap ${hi}`, align: "r" as const }] : []), { head: "" }],
    metricRows,
  );
  printNote("Differences are paired per question, in points, with a 95% bootstrap interval; green or red when the interval excludes 0.");

  // ── by number of parts ──
  const partCounts = [...new Set(questions.map((q) => q.parts.length))].sort();
  if (partCounts.length > 1) {
    heading("By number of parts", hasLookups ? "parts looked up · parts answered (code)" : "parts answered (code)");
    printTable(
      [{ head: "Parts" }, { head: "Questions", align: "r" }, ...caps.map((c) => ({ head: `cap ${c}`, align: "r" as const }))],
      partCounts.map((n) => {
        const ids = new Set(questions.filter((q) => q.parts.length === n).map((q) => q.id));
        return [
          String(n),
          String(ids.size),
          ...caps.map((cap): Cell => {
            const ans = summarise(rows, cap, partsAnsweredShare, ids);
            const look = summarise(rows, cap, lookedUpShare, ids);
            return hasLookups ? `${pct(look.mean)} · ${pct(ans.mean)}` : shareCell(ans.mean);
          }),
        ];
      }),
    );
  }

  // ── per question ──
  heading("Per question", "per cap: parts answered by code per run · tool calls run (+blocked) in run 1 · ⚑ a flagged link");
  const perRows: Cell[][] = [];
  const categories = [...new Set(questions.map((q) => q.category))];
  for (const [ci, c] of categories.entries()) {
    if (ci) perRows.push(SEPARATOR);
    for (const q of questions.filter((x) => x.category === c)) {
      perRows.push([
        q.id,
        [c, "dim"],
        String(q.parts.length),
        ...caps.map((cap): Cell => {
          const runs = rows.filter((r) => r.cap === cap && r.id === q.id).sort((a, b) => a.trial - b.trial);
          if (!runs.length) return ["–", "dim"];
          const first = runs[0]!;
          const answered = runs.map((r) => `${r.partsAnswered.filter(Boolean).length}`).join(" ");
          const all = runs.every((r) => r.partsAnswered.every(Boolean));
          const looked = first.lookedUp ? ` L${first.lookedUp.filter(Boolean).length}` : "";
          const text = `${answered}/${q.parts.length}${looked} · ${first.executed}${first.blocked ? `+${first.blocked}` : ""}${runs.some((r) => r.ungroundedLinks.length) ? " ⚑" : ""}`;
          return [text, all ? "green" : "yellow"];
        }),
      ]);
    }
  }
  printTable([{ head: "Question" }, { head: "Category" }, { head: "Parts", align: "r" }, ...caps.map((c) => ({ head: `cap ${c}`, align: "r" as const }))], perRows);
  if (hasLookups) printNote("L: parts looked up in run 1.");

  footer([
    `agent ${modelName(report.model ?? report.provider)}`,
    report.judge && `judge ${modelName(report.judge)}`,
    report.concurrency && report.concurrency > 1 ? `${report.concurrency} at a time` : undefined,
    report.hostedSpendUSD ? `hosted spend $${report.hostedSpendUSD.toFixed(4)}` : undefined,
    file && shortPath(file),
    "--answers shows every answer",
  ]);
}

/** Every question's first-run answer at each cap, with the per-part checks and the tool calls. */
export function printAnswers(report: Report) {
  heading("Answers", "first run at each cap");
  const caps = [...report.caps].sort((a, b) => b - a);
  for (const q of report.questions) {
    console.log();
    console.log(`  ${paint("bold", q.id)}  ${q.question}`);
    for (const cap of caps) {
      const r = report.rows.filter((x) => x.id === q.id && x.cap === cap).sort((a, b) => a.trial - b.trial)[0];
      if (!r) continue;
      console.log(`    ${paint(CAP_STYLE(cap, caps), `cap ${cap}`)}${paint("dim", `  ${r.covered}/${r.keyPoints} key points (judge) · ${r.executed} calls${r.blocked ? ` +${r.blocked} blocked` : ""} · ${formatMs(r.latencyMs)}`)}`);
      for (const c of r.toolCalls ?? []) block(`→ ${c.name}(${Object.values((c.args ?? {}) as object).join(", ")})`, "      ", 1, "dim");
      const checks = q.parts.map((p, i) => `${r.partsAnswered[i] ? "✓" : "✗"} ${p.ask}${r.lookedUp ? (r.lookedUp[i] ? " (looked up)" : " (not looked up)") : ""}`).join(" · ");
      block(checks, "      ", 3, "dim");
      if (r.answer) block(r.answer, "      ", 14);
    }
  }
}
