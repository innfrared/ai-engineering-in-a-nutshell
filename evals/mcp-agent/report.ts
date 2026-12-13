import { formatMs, mark, paint, printHeader as header, printSection, printSummary, printTable, progressPrefix, shortPath, type Cell } from "../terminal.ts";

/** Terminal output for the MCP agent eval: one line per question per cap, then a table per cap and a summary. */

export interface Row {
  id: string;
  parts: number;
  toolCalls: number;
  executed: number;
  blocked: number;
  covered: number;
  keyPoints: number;
  honestAboutGaps: boolean;
  ungroundedLinks: string[];
  latencyMs: number;
  answer?: string;
}

export interface Run {
  cap: number;
  summary: { keyPointsCovered: string; toolCalls: number; blocked: number; honestAboutGaps: string; ungroundedLinks: number; medianLatencyMs: number };
  rows: Row[];
}

export interface Report {
  date?: string;
  provider: string;
  runs: Run[];
}

export function printHeader(provider: string, model: string, judge: string, questions: number, caps: number[]) {
  header("MCP agent on multi-part questions", `${questions} questions at tool-call cap${caps.length === 1 ? "" : "s"} ${caps.join(" and ")}`, [
    ["agent", "cyan", `${provider}${model ? `: ${model}` : ""}${paint("dim", "  LangChain agent over the stdio MCP server (search_documents, ask_question)")}`],
    ["judge", "magenta", `${judge}${paint("dim", "  key points covered, honest about gaps")}`],
    ["guards", "green", "tool input/output checks; links not returned by a tool are flagged"],
  ]);
}

/** The line left behind for one question at one cap. */
export function printRow(i: number, n: number, cap: number, row: Row) {
  const complete = row.covered === row.keyPoints;
  console.log(
    `${progressPrefix(i, n, row.id, 5)}${paint("dim", `cap ${cap}`)}  ${mark(complete)} ${row.covered}/${row.keyPoints} key points  ` +
      `${row.executed} tool call${row.executed === 1 ? "" : "s"}${row.blocked ? paint("yellow", ` (+${row.blocked} blocked)`) : ""}` +
      `${row.honestAboutGaps ? "" : paint("red", "  not honest about gaps")}${row.ungroundedLinks.length ? paint("yellow", `  ${row.ungroundedLinks.length} flagged link${row.ungroundedLinks.length === 1 ? "" : "s"}`) : ""}` +
      paint("dim", `  ${formatMs(row.latencyMs)}`),
  );
}

export function printReport(report: Report, file?: string) {
  const runs = [...report.runs].sort((a, b) => b.cap - a.cap);
  printSection("Results", report.date ? `${report.date.slice(0, 16).replace("T", " ")} UTC` : "");
  printTable(
    [
      { head: "Tool-call cap" },
      { head: "Key points covered", align: "r" },
      { head: "Tool calls run (blocked)", align: "r" },
      { head: "Honest about gaps", align: "r" },
      { head: "Links not from a tool", align: "r" },
      { head: "Median latency", align: "r" },
    ],
    runs.map((r): Cell[] => [
      String(r.cap),
      r.summary.keyPointsCovered,
      `${r.summary.toolCalls} (${r.summary.blocked})`,
      r.summary.honestAboutGaps,
      [String(r.summary.ungroundedLinks), r.summary.ungroundedLinks ? "yellow" : "green"],
      formatMs(r.summary.medianLatencyMs),
    ]),
  );

  // Per question across caps: key points covered, tool calls run and blocked.
  const ids = [...new Set(runs.flatMap((r) => r.rows.map((x) => x.id)))];
  console.log();
  printTable(
    [{ head: "Question" }, { head: "Parts", align: "r" }, ...runs.map((r) => ({ head: `cap ${r.cap}`, align: "r" as const }))],
    ids.map((id): Cell[] => {
      const parts = runs.flatMap((r) => r.rows.filter((x) => x.id === id))[0]?.parts ?? 0;
      return [
        id,
        String(parts),
        ...runs.map((r): Cell => {
          const x = r.rows.find((row) => row.id === id);
          if (!x) return ["–", "dim"];
          const calls = x.executed + x.blocked;
          const text = `${x.covered}/${x.keyPoints} · ${x.executed}${x.blocked ? `+${x.blocked}` : ""} call${calls === 1 ? "" : "s"}${x.ungroundedLinks.length ? " ⚑" : ""}`;
          return [text, x.covered === x.keyPoints ? "green" : "yellow"];
        }),
      ];
    }),
  );
  console.log(paint("dim", "  key points covered · tool calls run (+blocked by the cap) · ⚑ links the grounding check flagged"));

  const lines: [string, string][] = runs.map((r) => [
    `Cap ${r.cap}`,
    `${r.summary.keyPointsCovered} key points · ${r.summary.toolCalls} calls run, ${r.summary.blocked} blocked · ${r.summary.ungroundedLinks} flagged link${r.summary.ungroundedLinks === 1 ? "" : "s"}`,
  ]);
  const flagged = runs.flatMap((r) => r.rows.filter((x) => x.ungroundedLinks.length).map((x) => `cap ${r.cap} ${x.id}`));
  if (flagged.length) lines.push(["Guard", `flagged links in ${flagged.join(", ")}${paint("dim", "  (a warning was appended to those answers)")}`]);
  const capped = runs.find((r) => r.summary.blocked > 0);
  if (capped) lines.push(["Cap effect", `at cap ${capped.cap}, ${capped.summary.blocked} calls were blocked; the agent answered those parts without a lookup`]);
  lines.push(["Agent", report.provider]);
  if (file) lines.push(["Saved", paint("dim", shortPath(file))]);
  printSummary(lines);
}
