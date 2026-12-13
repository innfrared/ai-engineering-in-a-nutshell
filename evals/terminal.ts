import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { styleText } from "node:util";

/**
 * Terminal output shared by the evals, so every suite reads the same when run live: a header that
 * says what is being compared, a status line that shows progress while models work, one line per
 * finished item, then a table and a short summary. Colours drop out when stdout is not a TTY or
 * NO_COLOR is set; the live status line is skipped without a TTY, so piped output stays clean.
 */

export type Style = Parameters<typeof styleText>[0];
export const paint = (style: Style, text: string) => styleText(style, text);
const TTY = Boolean(process.stdout.isTTY);

export const formatMs = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
export const formatUSD = (usd: number) => `$${usd.toFixed(usd > 0 && usd < 0.01 ? 6 : 4)}`;
export const formatScore = (x: number, digits = 2) => x.toFixed(digits);
export const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
export const mean = (xs: number[]) => (xs.length ? sum(xs) / xs.length : 0);
/** 95% Wilson score interval for k successes in n trials; sensible at 0/n and n/n, unlike the normal approximation. */
export function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (!n) return [0, 1];
  const p = k / n;
  const centre = (p + (z * z) / (2 * n)) / (1 + (z * z) / n);
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n);
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}
export const mark = (pass: boolean) => (pass ? paint("green", "✓") : paint("red", "✗"));

/** Title line, then one aligned line per participant: `[label, style, description]`. */
export function printHeader(title: string, subtitle: string, lines: [string, Style, string][] = []) {
  console.log();
  console.log(paint("bold", title) + (subtitle ? paint("dim", `  ·  ${subtitle}`) : ""));
  const width = Math.max(0, ...lines.map(([label]) => label.length));
  for (const [label, style, text] of lines) console.log(`  ${paint(style, label.padEnd(width))}  ${text}`);
  console.log();
}

export const note = (text: string) => console.log(paint("yellow", `  ! ${text}`));

/**
 * One status line redrawn in place with a running clock, so a slow local generation visibly makes
 * progress. clear() before printing a permanent line; stop() at the end.
 */
export function createStatus() {
  const started = performance.now();
  let text = "";
  const clock = () => {
    const s = Math.floor((performance.now() - started) / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  };
  const draw = () => TTY && text && process.stdout.write(`\r\x1b[K${text}  ${paint("dim", clock())}`);
  const timer = setInterval(draw, 1000);
  timer.unref();
  return {
    set(next: string) {
      text = next;
      draw();
    },
    clear() {
      text = "";
      if (TTY) process.stdout.write("\r\x1b[K");
    },
    /** Clears the status, then prints a permanent line. */
    log(line: string) {
      this.clear();
      console.log(line);
    },
    stop() {
      clearInterval(timer);
      this.clear();
    },
    elapsed: clock,
  };
}
export type Status = ReturnType<typeof createStatus>;

/** "[ 3/10] coding           " */
export const progressPrefix = (i: number, n: number, id: string, width = 17) =>
  `${paint("dim", `[${String(i).padStart(String(n).length)}/${n}]`)} ${id.padEnd(width)}`;

export type Cell = string | [string, Style];
const plain = (c: Cell) => (typeof c === "string" ? c : c[0]);
export interface Column {
  head: string;
  align?: "l" | "r";
}
export interface Group {
  label: string;
  from: number;
  to: number;
  style?: Style;
}
/** Pass in a table's rows to draw a rule, e.g. before a totals row. */
export const SEPARATOR: Cell[] = [];

/** An aligned table; optional groups draw a labelled rule over a span of columns. */
export function printTable(columns: Column[], rows: Cell[][], groups: Group[] = []) {
  const body = rows.filter((r) => r !== SEPARATOR);
  // Visible width: a string cell may already carry colour codes, which take no columns.
  const widths = columns.map((col, i) => Math.max(col.head.length, ...body.map((r) => visibleLength(plain(r[i] ?? "")))));
  const GAP = "  ";
  const cell = (c: Cell, i: number) => {
    const text = plain(c);
    const pad = " ".repeat(Math.max(0, widths[i]! - visibleLength(text)));
    const padded = columns[i]!.align === "r" ? pad + text : text + pad;
    return typeof c === "string" ? padded : paint(c[1], padded);
  };
  if (groups.length) {
    let line = "";
    let col = 0;
    for (const g of groups) {
      while (col < g.from) line += " ".repeat(widths[col++]!) + GAP;
      const span = sum(widths.slice(g.from, g.to + 1)) + GAP.length * (g.to - g.from);
      const label = ` ${g.label} `;
      const left = Math.max(0, Math.floor((span - label.length) / 2));
      line += paint(g.style ?? "dim", "─".repeat(left) + label + "─".repeat(Math.max(0, span - left - label.length))) + GAP;
      col = g.to + 1;
    }
    console.log("  " + line.trimEnd());
  }
  console.log("  " + paint("bold", columns.map((c, i) => cell(c.head, i)).join(GAP).trimEnd()));
  for (const r of rows) {
    if (r === SEPARATOR) console.log("  " + paint("dim", "─".repeat(sum(widths) + GAP.length * (widths.length - 1))));
    else console.log("  " + r.map(cell).join(GAP).trimEnd());
  }
}

export function printSection(title: string, subtitle = "") {
  console.log();
  console.log(paint("bold", title) + (subtitle ? paint("dim", `  ·  ${subtitle}`) : ""));
  console.log();
}

/** Summary block: label/value lines; a value may already contain painted text. */
export function printSummary(lines: [string, string][], title = "Summary") {
  console.log();
  console.log(paint("bold", title));
  const width = Math.max(12, ...lines.map(([l]) => l.length + 2));
  for (const [label, text] of lines) console.log(`  ${paint("bold", label.padEnd(width))}${text}`);
  console.log();
}

/** Path of a saved result, relative to where the command was run. */
export const shortPath = (file: string) => {
  const rel = relative(process.cwd(), file);
  return rel.startsWith("..") ? file : rel;
};

/** Reads a saved result for --report, which re-prints the last run without calling any model. */
export function loadSaved<T>(file: string | URL): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

const ANSI_CODE = /\x1b\[[0-9;]*m/g;
export const visibleLength = (s: string) => s.replace(ANSI_CODE, "").length;
/** Usable width for wrapped text: the terminal's, capped so long lines stay easy to read. */
export const textWidth = () => Math.min(process.stdout.columns || 100, 110);

/**
 * Word-wraps one line to `width` visible columns (colour codes don't count), prefixing every
 * output line with `indent`. Continuation lines hang under the text of a bullet or numbered item.
 */
export function wrapLine(line: string, width: number, indent = ""): string[] {
  const avail = Math.max(20, width - indent.length);
  if (visibleLength(line) <= avail) return [indent + line];
  const [, prefix = "", rest = ""] = line.match(/^((?:\x1b\[[0-9;]*m|\s)*)(.*)$/s)!;
  const marker = rest.replace(ANSI_CODE, "").match(/^(?:[•*-]|\d+\.)\s+/)?.[0].length ?? 0;
  const hang = " ".repeat(visibleLength(prefix) + marker);
  const out: string[] = [];
  let cur = prefix;
  let len = visibleLength(prefix);
  let started = false;
  for (const word of rest.split(/ +/)) {
    const w = visibleLength(word);
    if (started && len + 1 + w > avail) {
      out.push(indent + cur);
      cur = hang + word;
      len = hang.length + w;
    } else {
      cur += (started ? " " : "") + word;
      len += (started ? 1 : 0) + w;
    }
    started = true;
  }
  out.push(indent + cur);
  return out;
}

/** Wraps multi-line text; with maxLines, cuts it there and says how much was left out. */
export function wrapText(text: string, indent: string, maxLines = Infinity, width = textWidth()): string[] {
  const lines = text.split("\n").flatMap((l) => wrapLine(l, width, indent));
  if (lines.length <= maxLines) return lines;
  return [...lines.slice(0, maxLines), paint("dim", `${indent}… ${lines.length - maxLines} more lines (--full shows everything)`)];
}
