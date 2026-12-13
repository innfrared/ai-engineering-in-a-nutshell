import { median } from "../shared.ts";
import { formatMs, formatUSD, mark, paint, printHeader as header, printTable, SEPARATOR, shortPath, sum, type Cell, type Style } from "../terminal.ts";
import { block, dated, footer, heading, modelName, pct, printLines, printNote, shareCell } from "../mcp-agent/format.ts";
import { compareOn, isUnanswerable, perQuestion, summarise, unstable, type Metric, type Question, type Report, type Row } from "./metrics.ts";

/**
 * Terminal output for hand-written RAG vs the LangChain rebuild: a live line per answer; then the
 * report, which opens with what was found (sentences derived from the numbers), prints the
 * questions and what is checked, then the evidence. --answers adds every answer.
 */

export const IMPLEMENTATIONS: Record<string, string> = {
  "hand-written": "src/rag/: hybrid search → cross-encoder rerank → one answer call",
  langchain: "src/langchain/: MultiQueryRetriever (LLM-written queries) → same cross-encoder → answer chain",
};
const STYLE: Record<string, Style> = { "hand-written": "cyan", langchain: "green" };
const impl = (name: string) => paint(STYLE[name] ?? "reset", name);

type Meta = Pick<Report, "generator" | "judge" | "tracing" | "trials" | "questions"> & Partial<Pick<Report, "concurrency" | "legacy">>;

export function printHeader(r: Meta) {
  const sets = [...new Set(r.questions.map((q) => q.set))].join(" + ");
  header("Hand-written RAG vs LangChain", `${r.questions.length} questions (${sets}) × ${r.trials} run${r.trials === 1 ? "" : "s"}, same index, prompt, models and judge`, [
    ["hand-written", "cyan", IMPLEMENTATIONS["hand-written"]!],
    ["langchain", "green", IMPLEMENTATIONS.langchain!],
    ["generator", "dim", modelName(r.generator)],
    ["judge", "magenta", `${modelName(r.judge)}${paint("dim", "  claim-level faithfulness to the retrieved sources")}`],
    ["checks", "yellow", "in code: expected page retrieved, citations valid and on an expected page, abstains exactly on unanswerable questions"],
    ["tracing", "dim", r.tracing ? "LangSmith on (both implementations traced)" : "LangSmith off (LANGSMITH_TRACING=true to trace)"],
  ]);
}

/** The line left behind for one answer. */
export function rowLine(row: Row, total: number, done: number) {
  const faithful = row.faithfulness === null ? paint("dim", "n/a ") : paint(row.faithfulness === 1 ? "green" : "yellow", row.faithfulness.toFixed(2));
  const hit = row.hit === null ? paint("dim", "–") : mark(Boolean(row.hit));
  const flags = [row.invalidCitations ? paint("red", `${row.invalidCitations} invalid citation${row.invalidCitations === 1 ? "" : "s"}`) : "", row.abstainOk === 0 ? paint("yellow", row.abstained ? "abstained wrongly" : "should have abstained") : ""].filter(Boolean).join("  ");
  return (
    `${paint("dim", `[${String(done).padStart(String(total).length)}/${total}]`)} ${row.id.padEnd(20)} ${paint(STYLE[row.implementation] ?? "reset", row.implementation.padEnd(13))}` +
    `run ${row.trial}  ${hit} hit  faithful ${faithful}  ${paint("dim", `${row.llmCalls} LLM call${row.llmCalls === 1 ? "" : "s"} · ${formatMs(row.latencyMs)}`)}${flags ? `  ${flags}` : ""}`
  );
}

/** What the eval asks: every question by category with the pages that answer it. */
export function printTestData(r: Pick<Report, "questions">) {
  const categories = [...new Set(r.questions.map((q) => q.category))];
  for (const c of categories) {
    const group = r.questions.filter((q) => q.category === c);
    heading(`The questions: ${c}`, `${group.length}${c === "unanswerable" ? "  ·  the documentation does not cover these; the answer should say so" : ""}`);
    for (const q of group) {
      console.log(`  ${paint("bold", q.id.padEnd(20))}${q.question || paint("dim", "(question text not saved)")}`);
      if (q.expectedSources.length) block(`expected pages: ${q.expectedSources.join(", ")}`, " ".repeat(24), 2, "dim");
      if (q.reference) block(`good answer: ${q.reference}`, " ".repeat(24), 3, "dim");
    }
  }
}

// ── metrics ──
const hit: Metric = (r) => r.hit;
const recall: Metric = (r) => r.recall;
const faithful: Metric = (r) => r.faithfulness;
const cites: Metric = (r) => r.cites;
const citedExpected: Metric = (r) => r.citedExpected;
const invalid: Metric = (r) => (r.invalidCitations > 0 ? 1 : 0);
const abstainOk: Metric = (r) => r.abstainOk ?? null;
const latency: Metric = (r) => r.latencyMs;
const calls: Metric = (r) => r.llmCalls;

interface MetricDef {
  label: string;
  metric: Metric;
  /** Shares are shown as percentages; scores as 0–1. */
  kind: "share" | "score";
  lowerIsBetter?: boolean;
  note: string;
}
const QUALITY: MetricDef[] = [
  { label: "Expected page in top 5", metric: hit, kind: "share", note: "hit@5, answerable questions" },
  { label: "Recall@5", metric: recall, kind: "share", note: "share of expected pages in the top 5" },
  { label: "Faithfulness (judge)", metric: faithful, kind: "score", note: "share of the answer's claims the sources support" },
  { label: "Cites a source", metric: cites, kind: "share", note: "at least one valid [n]" },
  { label: "Cites an expected page", metric: citedExpected, kind: "share", note: "answerable questions" },
  { label: "Invalid citation", metric: invalid, kind: "share", lowerIsBetter: true, note: "answers with an [n] that matches no source" },
  { label: "Abstains correctly", metric: abstainOk, kind: "share", note: "says so on unanswerable questions, answers the rest" },
];

const fmt = (d: MetricDef, x: number) => (d.kind === "share" ? pct(x) : x.toFixed(2));
const fmtDiff = (d: MetricDef, x: number) => (d.kind === "share" ? `${x >= 0 ? "+" : "−"}${Math.abs(Math.round(x * 100))}` : `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(2)}`);

export function printReport(report: Report, file?: string, middle?: () => void) {
  const [a = "hand-written", b = "langchain"] = report.implementations;
  const rows = report.rows;
  const questions = report.questions;
  const answerable = new Set(questions.filter((q) => !isUnanswerable(q)).map((q) => q.id));

  // ── what we found ──
  heading("What we found", `${questions.length} questions × ${report.trials} run${report.trials === 1 ? "" : "s"} per implementation${report.date ? `  ·  ${dated(report.date)}` : ""}${report.legacy ? "  ·  saved in the first format (one run, no question text)" : ""}`);
  const lines: [string, string][] = [];
  const sideBySide = (d: MetricDef, ids?: Set<string>) => {
    const sa = summarise(rows, a, d.metric, ids);
    const sb = summarise(rows, b, d.metric, ids);
    if (!sa.n || !sb.n) return null;
    const c = compareOn(rows, a, b, d.metric, ids);
    const good = d.lowerIsBetter ? c.meanDiff < 0 : c.meanDiff > 0;
    const verdict = c.clear ? paint(good ? STYLE[b]! : STYLE[a]!, `clearly ${good ? "better" : "worse"} with ${b}`) : paint("dim", "within noise");
    const iv = (s: typeof sa) => paint("dim", `(${fmt(d, s.interval[0])}–${fmt(d, s.interval[1])})`);
    return `${impl(a)} ${fmt(d, sa.mean)} ${iv(sa)} vs ${impl(b)} ${fmt(d, sb.mean)} ${iv(sb)}; ${b} ${fmtDiff(d, c.meanDiff)}${d.kind === "share" ? " points" : ""}, higher on ${c.better} and lower on ${c.worse} of ${c.n} questions: ${verdict}`;
  };
  for (const [label, d] of [["Retrieval", QUALITY[0]!], ["Faithfulness", QUALITY[2]!], ["Abstention", QUALITY[6]!]] as const) {
    const text = sideBySide(d);
    if (text) lines.push([label, text]);
  }
  const bad = rows.filter((r) => r.invalidCitations > 0);
  lines.push([
    "Citations",
    `${[a, b].map((n) => `${n} cites an expected page in ${pct(summarise(rows, n, citedExpected).mean)}`).join(", ")}; ` +
      (bad.length ? paint("yellow", `${bad.length} answers had an invalid [n] (${[...new Set(bad.map((r) => `${r.implementation} ${r.id}`))].slice(0, 4).join(", ")})`) : "no answer cited a number that matches no source"),
  ]);
  const categories = [...new Set(questions.map((q) => q.category))].filter((c) => c !== "unanswerable");
  if (categories.length > 1) {
    const byCat = categories.map((c) => {
      const ids = new Set(questions.filter((q) => q.category === c).map((q) => q.id));
      return `${c}: ${pct(summarise(rows, a, hit, ids).mean)} vs ${pct(summarise(rows, b, hit, ids).mean)}`;
    });
    lines.push(["By category", `${byCat.join(paint("dim", " · "))} ${paint("dim", `(expected page in the top 5, ${a} vs ${b})`)}`]);
  }
  const missedBoth = [...answerable].filter((id) => [a, b].every((n) => perQuestion(rows, n, hit).get(id) === 0));
  if (missedBoth.length) lines.push(["Missed by both", `${missedBoth.join(", ")} ${paint("dim", "(no expected page in the top 5 in any run)")}`]);
  if (report.trials > 1) {
    const ua = unstable(rows, a, hit);
    const ub = unstable(rows, b, hit);
    lines.push(["Stability", `retrieval changed between runs on ${ua.length} questions for ${a} and ${ub.length} for ${b}${ub.length ? paint("dim", ` (${ub.slice(0, 6).join(", ")}${ub.length > 6 ? ", …" : ""})`) : ""}${paint("dim", "; LangChain's query variants are written by the model, so they vary")}`]);
  }
  const med = (n: string, m: Metric) => median(rows.filter((r) => r.implementation === n).map((r) => m(r)!));
  const la = med(a, latency);
  const lb = med(b, latency);
  const lc = compareOn(rows, a, b, latency);
  lines.push([
    "Cost of the extra steps",
    `${b} makes ${med(b, calls)} LLM calls per question vs ${med(a, calls)} and takes ${formatMs(lb)} vs ${formatMs(la)} (median, ${(lb / Math.max(la, 1)).toFixed(1)}×)` +
      paint("dim", `; slower on ${lc.better} of ${lc.n} questions`) +
      (sum(rows.map((r) => r.costUSD)) ? `; ${[a, b].map((n) => `${n} ${formatUSD((sum(rows.filter((r) => r.implementation === n).map((r) => r.costUSD)) / Math.max(1, rows.filter((r) => r.implementation === n).length)) * 100)}`).join(" vs ")} per 100 questions` : paint("dim", `; $0 (generator ${modelName(report.generator)} runs locally)`)),
  ]);
  printLines(lines);
  middle?.();

  // ── every metric ──
  heading("Every metric", "mean over questions (each question's runs averaged first), 95% interval over questions");
  const metricRows: Cell[][] = QUALITY.map((d) => {
    const sa = summarise(rows, a, d.metric);
    const sb = summarise(rows, b, d.metric);
    if (!sa.n || !sb.n) return [d.label, "–", "–", "–", "", [d.note, "dim"]];
    const c = compareOn(rows, a, b, d.metric);
    const good = d.lowerIsBetter ? c.meanDiff < 0 : c.meanDiff > 0;
    return [
      d.label,
      `${fmt(d, sa.mean)} ${paint("dim", `${fmt(d, sa.interval[0])}–${fmt(d, sa.interval[1])}`)}`,
      `${fmt(d, sb.mean)} ${paint("dim", `${fmt(d, sb.interval[0])}–${fmt(d, sb.interval[1])}`)}`,
      [`${fmtDiff(d, c.meanDiff)} (${fmtDiff(d, c.interval[0])}…${fmtDiff(d, c.interval[1])})`, c.clear ? (good ? "green" : "red") : "dim"],
      `${c.better}/${c.worse}`,
      [d.note, "dim"],
    ];
  });
  metricRows.push(SEPARATOR);
  for (const [label, m, f] of [["Median latency", latency, formatMs], ["LLM calls per question", calls, (x: number) => String(+x.toFixed(2))]] as const) {
    metricRows.push([label, f(med(a, m)), f(med(b, m)), "", "", ["median over every answer", "dim"]]);
  }
  printTable(
    [{ head: "" }, { head: a, align: "r" }, { head: b, align: "r" }, { head: `${b} − ${a}`, align: "r" }, { head: "higher/lower", align: "r" }, { head: "" }],
    metricRows,
  );
  printNote(`The difference is paired: per question, ${b} minus ${a}, averaged, with its 95% bootstrap interval; green or red when the interval excludes 0. higher/lower: questions where ${b} scored higher / lower.`);

  // ── by category ──
  const allCats = [...new Set(questions.map((q) => q.category))];
  if (allCats.length > 1) {
    heading("By category");
    printTable(
      [{ head: "Category" }, { head: "n", align: "r" }, ...[a, b].flatMap((n) => [{ head: "hit@5", align: "r" as const }, { head: "faithful", align: "r" as const }, { head: "abstains ok", align: "r" as const }])],
      allCats.map((c) => {
        const ids = new Set(questions.filter((q) => q.category === c).map((q) => q.id));
        const cell = (n: string, m: Metric, kind: "share" | "score"): Cell => {
          const s = summarise(rows, n, m, ids);
          return s.n ? (kind === "share" ? shareCell(s.mean) : s.mean.toFixed(2)) : ["–", "dim"];
        };
        return [c, String(ids.size), ...[a, b].flatMap((n) => [cell(n, hit, "share"), cell(n, faithful, "score"), cell(n, abstainOk, "share")])];
      }),
      [
        { label: a, from: 2, to: 4, style: STYLE[a] },
        { label: b, from: 5, to: 7, style: STYLE[b] },
      ],
    );
  }

  // ── per question ──
  heading("Per question", "expected page in the top 5, one mark per run  ·  faithfulness averaged over runs");
  const marks = (n: string, id: string) => {
    const xs = rows.filter((r) => r.implementation === n && r.id === id).sort((x, y) => x.trial - y.trial);
    return xs.map((r) => (r.hit === null ? (r.abstained ? paint("green", "∅") : paint("yellow", "∅")) : mark(Boolean(r.hit)))).join("");
  };
  const f = (n: string, id: string): Cell => {
    const v = perQuestion(rows, n, faithful).get(id);
    return v === null || v === undefined ? ["–", "dim"] : [v.toFixed(2), v === 1 ? "green" : v >= 0.75 ? "yellow" : "red"];
  };
  printTable(
    [{ head: "Question" }, { head: "Category" }, { head: a }, { head: "faithful", align: "r" }, { head: b }, { head: "faithful", align: "r" }, { head: "" }],
    questions.map((q) => [q.id, [q.category, "dim"], marks(a, q.id), f(a, q.id), marks(b, q.id), f(b, q.id), [q.question.length > 46 ? q.question.slice(0, 45) + "…" : q.question, "dim"]]),
  );
  printNote("∅: an unanswerable question; green when the answer said the documentation does not cover it, yellow when it answered anyway.");

  footer([`generator ${modelName(report.generator)}`, `judge ${modelName(report.judge)}`, report.concurrency ? `${report.concurrency} at a time` : undefined, report.hostedSpendUSD ? `hosted spend $${report.hostedSpendUSD.toFixed(4)}` : undefined, file && shortPath(file), "--answers shows every answer"]);
}

/** Every question's first-run answers side by side, with retrieved pages and unsupported claims. */
export function printAnswers(report: Report) {
  heading("Answers", "first run of each implementation");
  for (const q of report.questions) {
    console.log();
    console.log(`  ${paint("bold", q.id)}  ${q.question}`);
    if (q.expectedSources.length) console.log(paint("dim", `      expected: ${q.expectedSources.join(", ")}`));
    else console.log(paint("dim", "      expected: an answer that says the documentation does not cover this"));
    for (const name of report.implementations) {
      const r = report.rows.filter((x) => x.id === q.id && x.implementation === name).sort((x, y) => x.trial - y.trial)[0];
      if (!r) continue;
      console.log(`    ${impl(name)}${paint("dim", `  ${r.llmCalls} LLM calls · ${formatMs(r.latencyMs)}${r.faithfulness === null ? "" : ` · faithfulness ${r.faithfulness.toFixed(2)}`}`)}`);
      if (r.sources?.length) block(`sources: ${r.sources.map((s, i) => (q.expectedSources.includes(s) ? `✓ ${i + 1}. ${s}` : `${i + 1}. ${s}`)).join(", ")}`, "      ", 3, "dim");
      if (r.answer) block(r.answer, "      ", 10);
      for (const u of r.unsupported ?? []) block(`unsupported: ${u}`, "      ", 2, "red");
    }
  }
}

export type { Question };
