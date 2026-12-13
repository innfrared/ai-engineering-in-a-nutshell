import { formatMs, formatUSD, mark, paint, printHeader as header, printSection, printSummary, printTable, progressPrefix, shortPath, type Cell } from "../terminal.ts";

/** Terminal output for hand-written RAG vs the LangChain rebuild: one line per answer, then a side-by-side table. */

export interface Row {
  id: string;
  hit: number;
  recall: number;
  faithfulness: number | null;
  citedExpected: number;
  invalidCitations: number;
  latencyMs: number;
  llmCalls: number;
  costUSD: number;
  unsupported?: string[];
  answer?: string;
}

export interface Summary {
  hitRate: number;
  recall: number;
  faithfulness: number;
  citedExpected: number;
  invalidCitations: number;
  medianLatencyMs: number;
  llmCallsPerQuestion: number;
  costUSD: number;
}

export interface Report {
  date?: string;
  generator: string;
  judge: string;
  tracing: boolean;
  results: { implementation: string; summary: Summary; rows: Row[] }[];
}

const modelName = (described: string) => described.replace(/^\w+:/, "");
export const IMPLEMENTATIONS: Record<string, string> = {
  "hand-written": "src/rag/: hybrid search → cross-encoder rerank → one answer call",
  langchain: "src/langchain/: MultiQueryRetriever (LLM-written queries) → same cross-encoder → answer chain",
};

export function printHeader(r: Pick<Report, "generator" | "judge" | "tracing">, questions: number) {
  header("Hand-written RAG vs LangChain", `${questions} golden questions, same index, prompt, models and judge`, [
    ["hand-written", "cyan", IMPLEMENTATIONS["hand-written"]!],
    ["langchain", "green", IMPLEMENTATIONS.langchain!],
    ["generator", "dim", modelName(r.generator)],
    ["judge", "magenta", `${modelName(r.judge)}${paint("dim", "  claim-level faithfulness")}`],
    ["tracing", "dim", r.tracing ? "LangSmith on (both implementations traced)" : "LangSmith off (LANGSMITH_TRACING=true to trace)"],
  ]);
}

/** The line left behind for one answered question. */
export function printRow(i: number, n: number, implementation: string, row: Row) {
  const faithful = row.faithfulness === null ? paint("dim", "n/a") : paint(row.faithfulness === 1 ? "green" : "yellow", row.faithfulness.toFixed(2));
  console.log(
    `${progressPrefix(i, n, row.id, 5)}${paint(implementation === "langchain" ? "green" : "cyan", implementation.padEnd(13))}${mark(Boolean(row.hit))} hit  faithful ${faithful}  ` +
      paint("dim", `${row.llmCalls} LLM call${row.llmCalls === 1 ? "" : "s"} · ${formatMs(row.latencyMs)}`),
  );
}

export function printReport(report: Report, file?: string) {
  const { results } = report;
  printSection("Results", report.date ? `${report.date.slice(0, 16).replace("T", " ")} UTC` : "");
  // One row per metric, one column per implementation; the better value is bold.
  const metric = (label: string, get: (s: Summary) => number, format: (x: number) => string, higherIsBetter = true): Cell[] => {
    const values = results.map((r) => get(r.summary));
    const best = higherIsBetter ? Math.max(...values) : Math.min(...values);
    return [label, ...values.map((v): Cell => (results.length > 1 && v === best && values.some((x) => x !== best) ? [format(v), "bold"] : format(v)))];
  };
  const n = (r: (typeof results)[number]) => r.rows.length;
  printTable(
    [{ head: "" }, ...results.map((r) => ({ head: r.implementation, align: "r" as const }))],
    [
      metric("Hit rate@5", (s) => s.hitRate, (x) => x.toFixed(2)),
      metric("Recall@5", (s) => s.recall, (x) => x.toFixed(2)),
      metric("Faithfulness", (s) => s.faithfulness, (x) => x.toFixed(2)),
      metric("Cites an expected source", (s) => s.citedExpected, (x) => x.toFixed(2)),
      metric("Invalid citations", (s) => s.invalidCitations, String, false),
      metric("Median latency", (s) => s.medianLatencyMs, formatMs, false),
      metric("LLM calls per question", (s) => s.llmCallsPerQuestion, (x) => String(+x.toFixed(2)), false),
      ["Cost per 100 questions", ...results.map((r) => formatUSD((r.summary.costUSD / Math.max(n(r), 1)) * 100))],
    ],
  );
  console.log(paint("dim", "  bold: the better of the two"));

  const lines: [string, string][] = [];
  const [a, b] = results;
  if (a && b) {
    const quality = (r: typeof a) => r.summary.hitRate + r.summary.recall + r.summary.faithfulness;
    const better = quality(a) === quality(b) ? "equal" : quality(a) > quality(b) ? a.implementation : b.implementation;
    lines.push(["Quality", better === "equal" ? "equal on hit rate, recall and faithfulness" : `${paint("bold", better)} ahead on hit rate + recall + faithfulness`]);
    const slow = a.summary.medianLatencyMs > b.summary.medianLatencyMs ? a : b;
    const fast = slow === a ? b : a;
    lines.push(["Latency", `${slow.implementation} ${(slow.summary.medianLatencyMs / Math.max(fast.summary.medianLatencyMs, 1)).toFixed(1)}× slower (${formatMs(slow.summary.medianLatencyMs)} vs ${formatMs(fast.summary.medianLatencyMs)} median)`]);
    lines.push(["LLM calls", results.map((r) => `${r.implementation} ${+r.summary.llmCallsPerQuestion.toFixed(2)}`).join(" · ") + paint("dim", "  per question")]);
  }
  const misses = results.flatMap((r) => r.rows.filter((x) => !x.hit).map((x) => `${r.implementation}: ${x.id}`));
  if (misses.length) lines.push(["Misses", misses.join(", ") + paint("dim", "  (no expected source in the top 5)")]);
  const unsupported = results.flatMap((r) => r.rows.filter((x) => x.unsupported?.length).map((x) => `${r.implementation}: ${x.id}`));
  if (unsupported.length) lines.push(["Unsupported", unsupported.join(", ") + paint("dim", "  (answers with a claim the sources don't state)")]);
  const cost = results.reduce((s, r) => s + r.summary.costUSD, 0);
  lines.push(["Cost", cost ? results.map((r) => `${r.implementation} ${formatUSD(r.summary.costUSD)}`).join(" · ") + ` for ${a ? n(a) : 0} questions` : `$0${paint("dim", `  (generator ${modelName(report.generator)} runs locally)`)}`]);
  lines.push(["Tracing", report.tracing ? "LangSmith: both runs traced" : paint("dim", "LangSmith off for this run")]);
  if (file) lines.push(["Saved", paint("dim", shortPath(file))]);
  printSummary(lines);
}
