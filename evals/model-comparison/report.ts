import { MarkdownStream } from "../../src/cli/markdown.ts";
import { median } from "../shared.ts";
import { formatMs, formatUSD, note, paint, printHeader as header, printSummary, printTable, progressPrefix, SEPARATOR, shortPath, sum, textWidth, wrapText, type Cell, type Style } from "../terminal.ts";

/** Terminal output for the model comparison: live progress while it runs, and the final report. */

export interface Summary {
  ttftMs: number;
  latencyMs: number;
  latencyRangeMs: number[];
  tokensPerSecond: number;
  outputTokens: number;
  costUSD: number;
}

export interface Verdict {
  winner: "local" | "hosted" | "tie";
  consistent: boolean;
  reasons: string[];
  costUSD: number;
}

export interface Row {
  id: string;
  summary: { local: Summary; hosted: Summary };
  verdict: Verdict | null;
  answers: { local: string; hosted: string };
  /** Saved since the per-question view; older result files get them from the dataset. */
  prompt?: string;
  reference?: string;
}

export interface Report {
  date?: string;
  runs: number;
  models: { local: string; hosted: string; judge: string };
  rows: Row[];
}

const modelName = (described: string) => described.replace(/^\w+:/, "");

const WINNER_STYLE = { local: "green", hosted: "cyan", tie: "yellow" } as const;
function winner(v: Verdict | null): [string, Style] {
  if (!v) return ["–", "dim"];
  return [v.winner + (v.consistent ? "" : "*"), WINNER_STYLE[v.winner]];
}

export function printHeader(models: Report["models"], prompts: number, runs: number) {
  const judge = models.judge === "none" ? paint("dim", "none (--no-judge)") : `${modelName(models.judge)}${paint("dim", "  pairwise vs reference, both answer orders")}`;
  header(`Local vs hosted`, `${prompts} prompts × ${runs} run${runs === 1 ? "" : "s"} per model`, [
    ["local", "green", modelName(models.local)],
    ["hosted", "cyan", modelName(models.hosted)],
    ["judge", "magenta", judge],
  ]);
  if (models.judge !== "none" && modelName(models.judge).split(" ")[0] === modelName(models.local).split(" ")[0]) {
    note("the judge is the local model grading its own answers; --judge hosted gives an independent verdict");
    console.log();
  }
}

/** The line left behind once a prompt is done. */
export function printRow(i: number, n: number, row: Row) {
  const { local, hosted } = row.summary;
  const [w, style] = winner(row.verdict);
  console.log(
    `${progressPrefix(i, n, row.id)}${paint("green", "local")} ${formatMs(local.latencyMs).padStart(7)}   ` +
      `${paint("cyan", "hosted")} ${formatMs(hosted.latencyMs).padStart(7)}  ${paint("dim", formatUSD(hosted.costUSD))}   ` +
      `${paint("dim", "→")} ${paint(style, w)}`,
  );
}

export interface CardOptions {
  /** Lines shown per answer before it is cut; Infinity shows everything (--full). */
  maxLines: number;
}

const COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
/** Models answer in Markdown; render it like the chat CLI does, raw when piped. */
function renderMarkdown(text: string) {
  if (!COLOR) return text.trim();
  const md = new MarkdownStream();
  return (md.write(text.trim()) + md.end()).trimEnd();
}

const VERDICT_TEXT = { local: "local wins", hosted: "hosted wins", tie: "tie" } as const;

/**
 * One question in full: what was asked, what the judge expected, both answers with their
 * numbers, and the judge's verdict with its reasoning.
 */
export function printCard(i: number, n: number, row: Row, models: Report["models"], opts: CardOptions) {
  const width = textWidth();
  const [w, style] = winner(row.verdict);
  const title = ` ${i}/${n}  ${row.id} `;
  const verdict = row.verdict ? ` ${VERDICT_TEXT[row.verdict.winner]} ` : "";
  console.log();
  console.log(paint("dim", "──") + paint("bold", title) + paint("dim", "─".repeat(Math.max(2, width - title.length - verdict.length - 4))) + paint(style, verdict) + paint("dim", "──"));

  const block = (label: string, text: string | undefined, maxLines: number) => {
    if (!text) return;
    console.log(`  ${paint("bold", label)}`);
    for (const line of wrapText(text.trim(), "    ", maxLines)) console.log(line);
  };
  block("Question", row.prompt, opts.maxLines);
  block("Expected", row.reference ? paint("dim", row.reference) : undefined, opts.maxLines);

  const answer = (side: "local" | "hosted", color: "green" | "cyan") => {
    const s = row.summary[side];
    const cost = s.costUSD === 0 ? "$0" : formatUSD(s.costUSD);
    console.log();
    console.log(`  ${paint(color, "●")} ${paint(["bold", color], side.padEnd(6))}  ${modelName(models[side])}  ${paint("dim", `${formatMs(s.latencyMs)} · ${s.tokensPerSecond.toFixed(0)} tok/s · ${cost}`)}`);
    for (const line of wrapText(renderMarkdown(row.answers[side]), "    ", opts.maxLines)) console.log(line);
  };
  answer("local", "green");
  answer("hosted", "cyan");

  const v = row.verdict;
  if (!v) return;
  console.log();
  const agreement = v.consistent ? "both answer orders agreed" : "the two answer orders disagreed, so it counts as a tie";
  console.log(`  ${paint("magenta", "●")} ${paint(["bold", "magenta"], "judge ")}  ${paint(style, VERDICT_TEXT[v.winner])} ${paint("dim", `(${agreement})`)}`);
  // The judge saw the answers as A and B; the first judgement had local as A, the second hosted.
  const first = "judge saw local as A, hosted as B";
  const second = "judge saw hosted as A, local as B";
  const reasons = v.consistent ? [[first, v.reasons[0]!]] : [[first, v.reasons[0]!], [second, v.reasons[1]!]];
  for (const [mapping, reason] of reasons) {
    console.log(paint("dim", `    ${mapping}`));
    for (const line of wrapText(reason!.replace(/\s+/g, " "), "    ")) console.log(line);
  }
}

export function printReport(report: Report, file?: string) {
  const { rows } = report;
  const L = rows.map((r) => r.summary.local);
  const H = rows.map((r) => r.summary.hosted);
  const judged = rows.filter((r) => r.verdict);
  const tally = { hosted: 0, local: 0, tie: 0 };
  for (const r of judged) tally[r.verdict!.winner]++;
  const inconsistent = judged.filter((r) => !r.verdict!.consistent).length;
  const localTotal = sum(L.map((s) => s.latencyMs));
  const hostedTotal = sum(H.map((s) => s.latencyMs));
  const hostedCost = sum(H.map((s) => s.costUSD));
  const judgeCost = sum(judged.map((r) => r.verdict!.costUSD));
  const ttft = { local: median(L.map((s) => s.ttftMs)), hosted: median(H.map((s) => s.ttftMs)) };
  const tps = { local: median(L.map((s) => s.tokensPerSecond)), hosted: median(H.map((s) => s.tokensPerSecond)) };

  console.log();
  console.log(paint("bold", "Results") + paint("dim", `  ·  median of ${report.runs} run${report.runs === 1 ? "" : "s"}${report.date ? `  ·  ${report.date.slice(0, 16).replace("T", " ")} UTC` : ""}`));
  console.log();
  const fast = (a: number, b: number, lowerIsBetter = true): [Style, Style] =>
    (lowerIsBetter ? a <= b : a >= b) ? ["bold", "reset"] : ["reset", "bold"];
  printTable(
    [
      { head: "Prompt", align: "l" },
      { head: "TTFT", align: "r" },
      { head: "Total", align: "r" },
      { head: "tok/s", align: "r" },
      { head: "TTFT", align: "r" },
      { head: "Total", align: "r" },
      { head: "tok/s", align: "r" },
      { head: "Cost", align: "r" },
      { head: "Judge", align: "l" },
    ],
    [
      ...rows.map((r): Cell[] => {
        const { local: l, hosted: h } = r.summary;
        const [lt, ht] = fast(l.latencyMs, h.latencyMs);
        return [
          r.id,
          formatMs(l.ttftMs),
          [formatMs(l.latencyMs), lt],
          l.tokensPerSecond.toFixed(0),
          formatMs(h.ttftMs),
          [formatMs(h.latencyMs), ht],
          h.tokensPerSecond.toFixed(0),
          formatUSD(h.costUSD),
          winner(r.verdict),
        ];
      }),
      SEPARATOR,
      [
        ["Total / median", "bold"],
        formatMs(ttft.local),
        [formatMs(localTotal), "bold"],
        tps.local.toFixed(0),
        formatMs(ttft.hosted),
        [formatMs(hostedTotal), "bold"],
        tps.hosted.toFixed(0),
        [formatUSD(hostedCost), "bold"],
        judged.length ? `${tally.hosted}·${tally.local}·${tally.tie}` : "–",
      ],
    ],
    [
      { label: "local", from: 1, to: 3, style: "green" },
      { label: "hosted", from: 4, to: 7, style: "cyan" },
    ],
  );
  if (inconsistent) console.log(paint("dim", `  * the two answer orders disagreed, so it counts as a tie (position bias)`));

  const ratio = (a: number, b: number) => `${(Math.max(a, b) / Math.max(Math.min(a, b), 1e-9)).toFixed(1)}×`;
  const lines: [string, string][] = [
    [
      "Quality",
      judged.length
        ? `${paint("cyan", `hosted ${tally.hosted}`)} · ${paint("green", `local ${tally.local}`)} · ${paint("yellow", `tie ${tally.tie}`)}` +
            paint("dim", `  of ${judged.length} prompts, judged by ${modelName(report.models.judge)}`)
        : paint("dim", "not judged (--no-judge)"),
    ],
    [
      "First token",
      `local ${formatMs(ttft.local)} vs hosted ${formatMs(ttft.hosted)}  ` +
        paint("dim", `(${ttft.local <= ttft.hosted ? "local" : "hosted"} ${ratio(ttft.local, ttft.hosted)} sooner)`),
    ],
    [
      "Generation",
      `local ${tps.local.toFixed(0)} tok/s vs hosted ${tps.hosted.toFixed(0)} tok/s  ` +
        paint("dim", `(${tps.local >= tps.hosted ? "local" : "hosted"} ${ratio(tps.local, tps.hosted)} faster)`),
    ],
    [
      "End to end",
      `local ${formatMs(localTotal)} vs hosted ${formatMs(hostedTotal)} for all ${rows.length} prompts  ` +
        paint("dim", `(${localTotal <= hostedTotal ? "local" : "hosted"} ${ratio(localTotal, hostedTotal)} faster)`),
    ],
    [
      "Cost",
      `hosted ${formatUSD(hostedCost)} for ${rows.length} answers ≈ ${formatUSD((hostedCost / rows.length) * 1000)} per 1,000; local $0 per token` +
        (judgeCost ? paint("dim", `  (judge ${formatUSD(judgeCost)})`) : ""),
    ],
  ];
  if (file) lines.push(["Saved", paint("dim", shortPath(file))]);
  printSummary(lines);
}
