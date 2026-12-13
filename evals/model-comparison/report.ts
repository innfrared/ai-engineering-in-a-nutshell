import { MarkdownStream } from "../../src/cli/markdown.ts";
import { median } from "../shared.ts";
import { formatMs, formatUSD, mark, note, paint, printHeader as header, printTable, progressPrefix, SEPARATOR, shortPath, sum, textWidth, wrapText, type Cell, type Style } from "../terminal.ts";
import { allPass, describeCheck } from "./checks.ts";
import type { PairVerdict } from "./judge.ts";
import { categories, checkRate, flaky, judgeScore, judgeVsChecks, paired, SIDES, sideStat, tally, type Item, type Metric, type Report, type Side } from "./stats.ts";

/**
 * Terminal output for the model comparison: a live line per prompt while it runs; then the report,
 * which opens with what was found (sentences derived from the numbers), prints the prompts and what
 * is checked, and then the evidence. --answers adds every answer with the judge's reasoning.
 */

export type { Report, Row, Summary } from "./stats.ts";

const modelName = (described: string) => described.replace(/^\w+:/, "");
const pct = (x: number) => `${Math.round(x * 100)}%`;
const points = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(Math.round(x * 100))}`;
const SIDE_STYLE = { local: "green", hosted: "cyan" } as const;
const WINNER_STYLE = { local: "green", hosted: "cyan", tie: "yellow" } as const;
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
const dated = (date?: string) => (date ? `${date.slice(0, 16).replace("T", " ")} UTC` : "");
const shareStyle = (x: number): Style => (x >= 0.8 ? "green" : x >= 0.5 ? "yellow" : "red");
const shareCell = (x: number | null | undefined): Cell => (x === null || x === undefined ? ["–", "dim"] : [pct(x), shareStyle(x)]);

function winnerCell(v: PairVerdict | null | undefined): [string, Style] {
  if (!v) return ["–", "dim"];
  return [v.winner + (v.consistent ? "" : "*"), WINNER_STYLE[v.winner]];
}
const verdictText = (v: PairVerdict) => {
  const [text, style] = winnerCell(v);
  return paint(style, text);
};
/** A 0–2 grade as a mark: ● correct, ◐ partly, ○ wrong (a half grade, from orders that differed, rounds down). */
const gradeMark = (g: number) => (g >= 2 ? paint("green", "●") : g >= 1 ? paint("yellow", "◐") : paint("red", "○"));

export function printHeader(models: Report["models"], prompts: number, runs: number, judgeRuns = 1) {
  const judge =
    models.judge === "none"
      ? paint("dim", "none (--no-judge)")
      : `${modelName(models.judge)}${paint("dim", `  grades both answers against the reference and picks one, in both orders; ${judgeRuns === runs ? "every run" : `${judgeRuns} of ${runs} runs`}`)}`;
  header(`Local vs hosted`, `${prompts} prompts × ${runs} run${runs === 1 ? "" : "s"} per model`, [
    ["local", "green", modelName(models.local)],
    ["hosted", "cyan", modelName(models.hosted)],
    ["judge", "magenta", judge],
    ["checks", "yellow", `format, length, required facts and code test cases, checked in code on every run`],
  ]);
  if (models.judge !== "none" && modelName(models.judge).split(" ")[0] === modelName(models.local).split(" ")[0]) {
    note("the judge is the local model grading its own answers; --judge hosted gives an independent verdict");
    console.log();
  }
}

/** The line left behind once a prompt is done: code checks per run, the verdicts, and the timings. */
export function printRow(i: number, n: number, item: Item) {
  const checks = (side: Side) => {
    const marks = item.samples[side].map((s) => allPass(s.checks));
    return marks.every((m) => m === null) ? paint("dim", "–") : marks.map((m) => (m === null ? "·" : mark(m))).join("");
  };
  const verdicts = item.verdicts.map(verdictText).join(" ");
  const ms = (side: Side) => formatMs(median(item.samples[side].map((s) => s.latencyMs))).padStart(7);
  console.log(
    `${progressPrefix(i, n, item.id, 18)}${paint("dim", item.category.padEnd(14))}` +
      `${paint("green", "local")} ${checks("local")} ${ms("local")}   ${paint("cyan", "hosted")} ${checks("hosted")} ${ms("hosted")}` +
      (verdicts ? `   ${paint("dim", "→")} ${verdicts}` : ""),
  );
}

/** What the eval asks: every prompt by category, what a good answer contains, and the code checks. */
export function printTestData(items: Item[], opts: { maxLines: number }) {
  for (const category of categories(items)) {
    const group = items.filter((i) => i.category === category);
    heading(`The prompts: ${category}`, `${group.length} prompt${group.length === 1 ? "" : "s"}`);
    for (const item of group) {
      console.log();
      console.log(`  ${paint("bold", item.id)}`);
      if (item.prompt) for (const line of wrapText(item.prompt.trim(), "      ", opts.maxLines)) console.log(line);
      if (item.reference) for (const line of wrapText(`expected: ${item.reference}`, "      ")) console.log(paint("dim", line));
      if (item.checks.length) for (const line of wrapText(`checks: ${item.checks.map(describeCheck).join(" · ")}`, "      ")) console.log(paint("dim", line));
    }
  }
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
const GRADE_TEXT = (g: number) => (g >= 2 ? "correct" : g >= 1.5 ? "correct / partial" : g >= 1 ? "partial" : g > 0 ? "partial / wrong" : "wrong");

/**
 * One prompt in full: what was asked, what the judge expected, both first-run answers with their
 * numbers and code checks, later runs where they differ, and the judge's verdicts with reasoning.
 */
export function printCard(i: number, n: number, item: Item, models: Report["models"], opts: CardOptions) {
  const width = textWidth();
  const first = item.verdicts[0];
  const [, style] = winnerCell(first);
  const title = ` ${i}/${n}  ${item.id} `;
  const verdict = first ? ` ${VERDICT_TEXT[first.winner]} ` : "";
  console.log();
  console.log(paint("dim", "──") + paint("bold", title) + paint("dim", "─".repeat(Math.max(2, width - title.length - verdict.length - 4))) + paint(style, verdict) + paint("dim", "──"));

  const block = (label: string, text: string | undefined, maxLines: number) => {
    if (!text) return;
    console.log(`  ${paint("bold", label)}`);
    for (const line of wrapText(text.trim(), "    ", maxLines)) console.log(line);
  };
  block("Question", item.prompt, opts.maxLines);
  block("Expected", item.reference ? paint("dim", item.reference) : undefined, opts.maxLines);

  const answer = (side: Side) => {
    const color = SIDE_STYLE[side];
    const runs = item.samples[side];
    const s = runs[0]!;
    const cost = s.costUSD === 0 ? "$0" : formatUSD(s.costUSD);
    console.log();
    const truncated = s.finishReason === "length" ? paint("red", "  cut off at the output cap") : "";
    console.log(`  ${paint(color, "●")} ${paint(["bold", color], side.padEnd(6))}  ${modelName(models[side])}  ${paint("dim", `${formatMs(s.latencyMs)} · ${s.tokensPerSecond.toFixed(0)} tok/s · ${cost}`)}${truncated}`);
    for (const line of wrapText(renderMarkdown(s.text), "    ", opts.maxLines)) console.log(line);
    for (const [run, sample] of runs.entries()) {
      const failed = sample.checks.filter((c) => !c.pass);
      const tag = runs.length > 1 ? `run ${run + 1}  ` : "";
      if (!sample.checks.length) continue;
      if (!failed.length) console.log(paint("dim", `    ${tag}`) + paint("green", `✓ ${sample.checks.length === 1 ? "the check passed" : `all ${sample.checks.length} checks passed`}`));
      else for (const line of wrapText(`${tag}✗ ${failed.map((c) => `${c.label}${c.detail ? ` (${c.detail})` : ""}`).join(" · ")}`, "    ")) console.log(paint("red", line));
      if (run > 0 && sample.text !== s.text) for (const line of wrapText(paint("dim", renderMarkdown(sample.text)), "      ", 6)) console.log(line);
    }
  };
  answer("local");
  answer("hosted");

  for (const [run, v] of item.verdicts.entries()) {
    console.log();
    const [, vs] = winnerCell(v);
    const agreement = v.consistent ? "both answer orders agreed" : "the two answer orders disagreed, so it counts as a tie";
    const grades = v.grades ? paint("dim", `  ·  local ${GRADE_TEXT(v.grades.local)}, hosted ${GRADE_TEXT(v.grades.hosted)}`) : "";
    const tag = item.verdicts.length > 1 ? ` run ${run + 1}` : "";
    console.log(`  ${paint("magenta", "●")} ${paint(["bold", "magenta"], `judge${tag}`)}  ${paint(vs, VERDICT_TEXT[v.winner])} ${paint("dim", `(${agreement})`)}${grades}`);
    // The judge saw the answers as A and B; the first judgement had local as A, the second hosted.
    const reasons: [string, string][] = v.consistent ? [["judge saw local as A, hosted as B", v.reasons[0]!]] : [["judge saw local as A, hosted as B", v.reasons[0]!], ["judge saw hosted as A, local as B", v.reasons[1]!]];
    for (const [mapping, reason] of reasons) {
      console.log(paint("dim", `    ${mapping}`));
      for (const line of wrapText(reason.replace(/\s+/g, " "), "    ", opts.maxLines)) console.log(line);
    }
  }
}

const statText = (s: ReturnType<typeof sideStat>) => (s ? `${pct(s.mean)} ${paint("dim", `(${pct(s.interval[0])}–${pct(s.interval[1])})`)}` : "–");
function comparison(c: ReturnType<typeof paired>, what: string) {
  if (!c) return "";
  const lead = c.meanDiff >= 0 ? "hosted" : "local";
  const verdict = c.clear ? paint(SIDE_STYLE[lead], `a clear lead for ${lead}`) : paint("dim", "within noise");
  return `hosted ${points(c.meanDiff)} points ${paint("dim", `(${points(c.interval[0])} to ${points(c.interval[1])})`)}, ${what} better on ${c.better} and worse on ${c.worse} of ${c.n} prompts: ${verdict}`;
}

/**
 * The report: what was found, then `middle` (the test data, unless --brief), then the evidence
 * tables (by category, per prompt, speed and cost).
 */
export function printReport(report: Report, items: Item[], file?: string, middle?: () => void) {
  const L = items.flatMap((i) => i.samples.local);
  const H = items.flatMap((i) => i.samples.hosted);
  const graded = items.some((i) => judgeScore(i, "local") !== null);
  const primary: Metric = graded ? judgeScore : checkRate;
  const t = tally(items);
  const judgeCost = sum(items.flatMap((i) => i.verdicts.map((v) => v.costUSD)));
  const ttft = { local: median(L.map((s) => s.ttftMs)), hosted: median(H.map((s) => s.ttftMs)) };
  const tps = { local: median(L.map((s) => s.tokensPerSecond)), hosted: median(H.map((s) => s.tokensPerSecond)) };
  const perPrompt = { local: median(L.map((s) => s.latencyMs)), hosted: median(H.map((s) => s.latencyMs)) };
  const hostedCost = sum(H.map((s) => s.costUSD));
  const ratio = (a: number, b: number) => `${(Math.max(a, b) / Math.max(Math.min(a, b), 1e-9)).toFixed(1)}×`;
  const runs = report.runs;

  // ── what we found ──
  heading("What we found", `${items.length} prompts in ${categories(items).length} categories, ${runs} run${runs === 1 ? "" : "s"} per model${report.date ? `  ·  ${dated(report.date)}` : ""}`);
  const lines: [string, string][] = [];
  if (graded) {
    lines.push([
      "Judge",
      `${paint("cyan", "hosted")} ${statText(sideStat(items, "hosted", judgeScore))} vs ${paint("green", "local")} ${statText(sideStat(items, "local", judgeScore))} of full marks. ${comparison(paired(items, judgeScore), "graded")}`,
    ]);
  }
  const checked = sideStat(items, "local", checkRate);
  if (checked) {
    lines.push([
      "Code checks",
      `${paint("cyan", "hosted")} ${statText(sideStat(items, "hosted", checkRate))} vs ${paint("green", "local")} ${statText(checked)} of runs pass every check. ${comparison(paired(items, checkRate), "passing")}`,
    ]);
  }
  if (t.total) {
    lines.push([
      "Pairwise",
      `${paint("cyan", `hosted preferred ${t.hosted}`)} · ${paint("green", `local ${t.local}`)} · ${paint("yellow", `tie ${t.tie}`)} of ${t.total} judged pairs` +
        (t.inconsistent ? paint("dim", ` (${t.inconsistent} ties are position bias: the two orders disagreed)`) : ""),
    ]);
  } else lines.push(["Judge", paint("dim", "not judged (--no-judge)")]);
  const gaps = categories(items)
    .map((c) => {
      const group = items.filter((i) => i.category === c);
      const l = sideStat(group, "local", primary);
      const h = sideStat(group, "hosted", primary);
      return l && h ? { c, l: l.mean, h: h.mean, gap: h.mean - l.mean } : null;
    })
    .filter((g): g is NonNullable<typeof g> => g !== null)
    .sort((a, b) => b.gap - a.gap);
  if (gaps.length) {
    const ahead = gaps.filter((g) => g.gap > 0.05);
    const level = gaps.filter((g) => g.gap <= 0.05);
    const show = (g: (typeof gaps)[number]) => `${g.c} ${pct(g.l)} → ${pct(g.h)}`;
    lines.push([
      "By category",
      [ahead.length ? `hosted ahead on ${ahead.map(show).join(", ")}` : "", level.length ? `local level or ahead on ${level.map(show).join(", ")}` : ""].filter(Boolean).join(paint("dim", " · ")) +
        paint("dim", ` (local → hosted, ${graded ? "judge" : "code checks"}; few prompts per category, so read these as directions)`),
    ]);
  }
  const failBoth = items.filter((i) => checkRate(i, "local") === 0 && checkRate(i, "hosted") === 0).map((i) => i.id);
  if (failBoth.length) lines.push(["Both fail", `${failBoth.join(", ")} ${paint("dim", "(no run of either model passed the checks)")}`]);
  if (items.some((i) => i.samples.local.length > 1)) {
    const fl = flaky(items, "local").map((i) => i.id);
    const fh = flaky(items, "hosted").map((i) => i.id);
    const changed = (side: Side) => items.filter((i) => new Set(i.samples[side].map((s) => s.text.trim())).size > 1).length;
    lines.push([
      "Stability",
      `answers differed between runs on ${changed("local")} prompts for local and ${changed("hosted")} for hosted; the check result flipped on ` +
        `${fl.length ? `${fl.length} for local (${fl.join(", ")})` : "none for local"} and ${fh.length ? `${fh.length} for hosted (${fh.join(", ")})` : "none for hosted"}`,
    ]);
  }
  const jc = judgeVsChecks(items);
  if (jc.both) {
    const list = (xs: string[]) => `${xs.slice(0, 4).join(", ")}${xs.length > 4 ? ` and ${xs.length - 4} more` : ""}`;
    lines.push([
      "Judge vs checks",
      !jc.lenient.length && !jc.harsh.length
        ? `agree on all ${jc.both} judged answers that have checks`
        : [
            jc.lenient.length ? `judge said correct although a check failed on ${jc.lenient.length} of ${jc.both} (${list(jc.lenient)})` : "",
            jc.harsh.length ? `said wrong although every check passed on ${jc.harsh.length} (${list(jc.harsh)})` : "",
          ]
            .filter(Boolean)
            .join("; ") + paint("dim", "  (checks test form and key facts, the judge tests meaning; --answers shows both)"),
    ]);
  }
  const cut = SIDES.map((s) => [s, items.flatMap((i) => i.samples[s]).filter((x) => x.finishReason === "length").length] as const).filter(([, n]) => n);
  if (cut.length) lines.push(["Cut off", cut.map(([s, n]) => `${s} ${n} answer${n === 1 ? "" : "s"} hit the output cap`).join(", ")]);
  lines.push([
    "Speed",
    `first token: local ${formatMs(ttft.local)} vs hosted ${formatMs(ttft.hosted)} (${ttft.local <= ttft.hosted ? "local" : "hosted"} ${ratio(ttft.local, ttft.hosted)} sooner). ` +
      `Generation: local ${tps.local.toFixed(0)} vs hosted ${tps.hosted.toFixed(0)} tok/s (${tps.local >= tps.hosted ? "local" : "hosted"} ${ratio(tps.local, tps.hosted)} faster). ` +
      `A whole answer: median ${formatMs(perPrompt.local)} local vs ${formatMs(perPrompt.hosted)} hosted.`,
  ]);
  lines.push([
    "Cost",
    `hosted ${formatUSD(hostedCost)} for ${H.length} answers ≈ ${formatUSD((hostedCost / Math.max(1, H.length)) * 1000)} per 1,000; local $0 per token` + (judgeCost ? paint("dim", `  (judge ${formatUSD(judgeCost)})`) : ""),
  ]);
  printLines(lines);
  middle?.();

  // ── by category ──
  heading("By category", `share of full marks (judge) and of runs passing every check, 95% interval over prompts`);
  const catRows: Cell[][] = categories(items).map((c) => {
    const group = items.filter((i) => i.category === c);
    const d = paired(group, primary);
    const tt = tally(group);
    return [
      c,
      String(group.length),
      shareCell(sideStat(group, "local", checkRate)?.mean),
      shareCell(sideStat(group, "hosted", checkRate)?.mean),
      ...(graded ? [shareCell(sideStat(group, "local", judgeScore)?.mean), shareCell(sideStat(group, "hosted", judgeScore)?.mean)] : []),
      d ? [`${points(d.meanDiff)} (${points(d.interval[0])}…${points(d.interval[1])})`, d.clear ? SIDE_STYLE[d.meanDiff > 0 ? "hosted" : "local"] : "dim"] : "–",
      tt.total ? `${tt.hosted}·${tt.local}·${tt.tie}` : "–",
    ];
  });
  const all = (() => {
    const d = paired(items, primary);
    const tt = tally(items);
    return [
      ["All", "bold"],
      String(items.length),
      shareCell(sideStat(items, "local", checkRate)?.mean),
      shareCell(sideStat(items, "hosted", checkRate)?.mean),
      ...(graded ? [shareCell(sideStat(items, "local", judgeScore)?.mean), shareCell(sideStat(items, "hosted", judgeScore)?.mean)] : []),
      d ? [`${points(d.meanDiff)} (${points(d.interval[0])}…${points(d.interval[1])})`, d.clear ? SIDE_STYLE[d.meanDiff > 0 ? "hosted" : "local"] : "dim"] : "–",
      tt.total ? `${tt.hosted}·${tt.local}·${tt.tie}` : "–",
    ] as Cell[];
  })();
  printTable(
    [
      { head: "Category" },
      { head: "n", align: "r" },
      { head: "local", align: "r" },
      { head: "hosted", align: "r" },
      ...(graded ? [{ head: "local", align: "r" as const }, { head: "hosted", align: "r" as const }] : []),
      { head: "Hosted − local", align: "r" },
      { head: "Wins h·l·t", align: "r" },
    ],
    [...catRows, SEPARATOR, all],
    [{ label: "code checks", from: 2, to: 3 }, ...(graded ? [{ label: "judge", from: 4, to: 5, style: "magenta" as Style }] : [])],
  );
  printNote(
    `Hosted − local: the paired difference in ${graded ? "judge score" : "code-check pass rate"} on the same prompts, in points, with its 95% bootstrap interval; coloured when the interval excludes 0. Wins: pairwise verdicts over judged runs, hosted · local · tie.`,
  );

  // ── per prompt ──
  heading("Per prompt", `code checks per run ✓✗  ·  judge grade per judged run ● correct ◐ partial ○ wrong`);
  const firstFailure = (i: Item) => {
    for (const side of SIDES) {
      const f = i.samples[side].flatMap((s) => s.checks).find((c) => !c.pass);
      if (f) return `${side}: ${f.label}`;
    }
    return "";
  };
  const checkMarks = (i: Item, side: Side) => {
    const marks = i.samples[side].map((s) => allPass(s.checks));
    return marks.every((m) => m === null) ? paint("dim", "–") : marks.map((m) => (m === null ? "·" : mark(m))).join("");
  };
  const gradeMarks = (i: Item, side: Side) => i.verdicts.map((v) => (v.grades ? gradeMark(v.grades[side]) : paint("dim", "·"))).join("") || paint("dim", "–");
  const perRows: Cell[][] = [];
  for (const [ci, c] of categories(items).entries()) {
    if (ci) perRows.push(SEPARATOR);
    for (const i of items.filter((x) => x.category === c)) {
      perRows.push([
        i.id,
        [c, "dim"],
        checkMarks(i, "local"),
        checkMarks(i, "hosted"),
        ...(graded ? [gradeMarks(i, "local"), gradeMarks(i, "hosted")] : []),
        i.verdicts.map(verdictText).join(" ") || paint("dim", "–"),
        [(() => {
          const f = firstFailure(i);
          return f.length > 44 ? f.slice(0, 43) + "…" : f;
        })(), "dim"],
      ]);
    }
  }
  printTable(
    [
      { head: "Prompt" },
      { head: "Category" },
      { head: "local" },
      { head: "hosted" },
      ...(graded ? [{ head: "local" }, { head: "hosted" }] : []),
      { head: "Verdict" },
      { head: "First failed check" },
    ],
    perRows,
    [{ label: "checks", from: 2, to: 3 }, ...(graded ? [{ label: "judge", from: 4, to: 5, style: "magenta" as Style }] : [])],
  );
  if (t.inconsistent) printNote("* the two answer orders disagreed, so the verdict counts as a tie (position bias)");

  // ── speed and cost ──
  heading("Speed and cost", `medians over ${runs} run${runs === 1 ? "" : "s"} per prompt`);
  const fast = (a: number, b: number): [Style, Style] => (a <= b ? ["bold", "reset"] : ["reset", "bold"]);
  const speedRows: Cell[][] = [];
  for (const [ci, c] of categories(items).entries()) {
    if (ci) speedRows.push(SEPARATOR);
    for (const i of items.filter((x) => x.category === c)) {
      const { local: l, hosted: h } = i.summary;
      const [lt, ht] = fast(l.latencyMs, h.latencyMs);
      speedRows.push([i.id, formatMs(l.ttftMs), [formatMs(l.latencyMs), lt], l.tokensPerSecond.toFixed(0), String(Math.round(l.outputTokens)), formatMs(h.ttftMs), [formatMs(h.latencyMs), ht], h.tokensPerSecond.toFixed(0), String(Math.round(h.outputTokens)), formatUSD(h.costUSD)]);
    }
  }
  const total = (side: Side) => sum(items.map((i) => i.summary[side].latencyMs));
  speedRows.push(SEPARATOR, [
    ["Median / total", "bold"],
    formatMs(ttft.local),
    [formatMs(total("local")), "bold"],
    tps.local.toFixed(0),
    "",
    formatMs(ttft.hosted),
    [formatMs(total("hosted")), "bold"],
    tps.hosted.toFixed(0),
    "",
    [formatUSD(sum(items.map((i) => i.summary.hosted.costUSD))), "bold"],
  ]);
  printTable(
    [
      { head: "Prompt" },
      { head: "TTFT", align: "r" },
      { head: "Total", align: "r" },
      { head: "tok/s", align: "r" },
      { head: "Out", align: "r" },
      { head: "TTFT", align: "r" },
      { head: "Total", align: "r" },
      { head: "tok/s", align: "r" },
      { head: "Out", align: "r" },
      { head: "Cost", align: "r" },
    ],
    speedRows,
    [
      { label: "local", from: 1, to: 4, style: "green" },
      { label: "hosted", from: 5, to: 9, style: "cyan" },
    ],
  );
  printNote("TTFT: time to the first token. Total: the whole answer. tok/s: output tokens over the time after the first token. Out: output tokens. The totals row sums the per-prompt medians, i.e. one pass over every prompt.");

  console.log();
  console.log(
    paint(
      "dim",
      `  local ${modelName(report.models.local)}  ·  hosted ${modelName(report.models.hosted)}  ·  judge ${modelName(report.models.judge)}` +
        `${report.hostedSpendUSD ? `  ·  hosted spend $${report.hostedSpendUSD.toFixed(4)}` : ""}${file ? `  ·  ${shortPath(file)}` : ""}  ·  --answers shows every answer`,
    ),
  );
  console.log();
}
