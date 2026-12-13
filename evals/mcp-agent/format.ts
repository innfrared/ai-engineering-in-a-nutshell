import { paint, textWidth, wrapText, type Cell, type Style } from "../terminal.ts";

/**
 * Report helpers shared by the week-5 evals (LangChain comparison and MCP agent), in the style of
 * the retrieval and memory reports: headings, wrapped notes, label/value lines and intervals.
 */

export const modelName = (described?: string) => (described ?? "–").replace(/^\w+:/, "");
export const pct = (x: number) => `${Math.round(x * 100)}%`;
/** A difference of two shares in percentage points, signed. */
export const points = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(Math.round(x * 100))} points`;
export const dated = (date?: string) => (date ? `${date.slice(0, 16).replace("T", " ")} UTC` : "");
/** "72% (61–83%)": a share with its 95% interval. */
export const shareWithInterval = (x: number, [low, high]: [number, number]) => `${pct(x)} ${paint("dim", `(${pct(low)}–${pct(high)})`)}`;
/** "0.94 (0.90–0.97)": a 0–1 score with its 95% interval. */
export const scoreWithInterval = (x: number, [low, high]: [number, number]) => `${x.toFixed(2)} ${paint("dim", `(${low.toFixed(2)}–${high.toFixed(2)})`)}`;
export const shareStyle = (x: number): Style => (x >= 0.85 ? "green" : x >= 0.6 ? "yellow" : "red");
export const shareCell = (x: number | null): Cell => (x === null ? ["–", "dim"] : [pct(x), shareStyle(x)]);
export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

export function heading(title: string, detail = "") {
  console.log();
  console.log(paint("bold", title) + (detail ? paint("dim", `  ·  ${detail}`) : ""));
}

export const printNote = (text: string) => wrapText(text, "  ", Infinity, textWidth()).forEach((l) => console.log(paint("dim", l)));

/** Label/value lines, the value wrapped so continuation lines stay under it. */
export function printLines(lines: [string, string][]) {
  if (!lines.length) return;
  const width = Math.max(...lines.map(([l]) => l.length)) + 2;
  for (const [label, text] of lines) {
    wrapText(text, "", Infinity, textWidth() - width - 2).forEach((x, i) => console.log(`  ${i ? " ".repeat(width) : paint("bold", label.padEnd(width))}${x}`));
  }
}

/** Text wrapped under an indent and cut to `maxLines`, with "…" where it was cut. */
export function block(text: string, indent: string, maxLines = Infinity, style?: Style) {
  const lines = wrapText(text.trim(), "", Infinity, textWidth() - indent.length);
  const shown = lines.slice(0, maxLines);
  if (lines.length > maxLines) shown[shown.length - 1] += " …";
  shown.forEach((l) => console.log(indent + (style ? paint(style, l) : l)));
}

export function footer(parts: (string | undefined | false)[]) {
  console.log();
  console.log(paint("dim", `  ${parts.filter(Boolean).join("  ·  ")}`));
  console.log();
}

/**
 * A paired difference described in words: "+12 points (3 to 21), clear" or "no clear difference
 * (−4 to 9 points)". `interval` is the 95% bootstrap interval of the mean per-question difference.
 */
export function describeDifference(meanDiff: number, interval: [number, number], unit: "points" | "score" = "points") {
  const fmt = (x: number) => (unit === "points" ? `${x >= 0 ? "+" : "−"}${Math.abs(Math.round(x * 100))}` : `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(2)}`);
  const range = `${fmt(interval[0])} to ${fmt(interval[1])}${unit === "points" ? " points" : ""}`;
  const clear = interval[0] > 0 || interval[1] < 0;
  return clear ? `${fmt(meanDiff)}${unit === "points" ? " points" : ""} (${range})` : `no clear difference (${range})`;
}
