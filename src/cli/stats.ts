import { styleText } from "node:util";
import { formatUSD } from "../llm/chat.ts";

/**
 * The closing stats line of the CLIs: each figure in its own colour, labels and separators dim.
 * Colours follow the figure, not the command: model cyan, counts yellow, cost green, first token
 * magenta, total time blue. styleText drops them when stdout is not a TTY or NO_COLOR is set.
 */
type Style = Parameters<typeof styleText>[0];
export interface StatPart {
  value: string;
  color: Style;
  before?: string;
  after?: string;
}

const dim = (text: string) => (text ? styleText("dim", text) : "");

export const seconds = (ms: number | null | undefined) => (ms == null ? "?" : ms < 1000 ? `${ms.toFixed(0)} ms` : `${(ms / 1000).toFixed(1)} s`);

const render = (p: StatPart) => dim(p.before ?? "") + styleText(p.color, p.value) + dim(p.after ?? "");

/** Parts separated by a dim dot; a part may itself be several figures (see tokensPart). */
export const statsLine = (parts: (StatPart | StatPart[])[]) =>
  parts.map((p) => (Array.isArray(p) ? p.map(render).join("") : render(p))).join(dim("  ·  "));

/** "gpt-6-luna (hosted)" */
export const modelPart = (model: string, provider: string): StatPart => ({ value: model, color: "cyan", after: ` (${provider})` });
/** "3 steps", "1 attempt" */
export const countPart = (n: number, noun: string): StatPart => ({ value: String(n), color: "yellow", after: ` ${noun}${n === 1 ? "" : "s"}` });
/** Local calls cost nothing; "$0" reads better than "$0.000000". */
export const costPart = (usd: number | null): StatPart => ({ value: usd === 0 ? "$0" : formatUSD(usd), color: "green" });
export const totalPart = (ms: number): StatPart => ({ value: seconds(ms), color: "blue", before: "total " });
/** "19 in / 318 out tokens", with cached and reasoning counts when the provider reports them. */
export const tokensPart = (input: number | undefined, output: number | undefined, cached?: number, reasoning?: number): StatPart[] => [
  { value: String(input ?? "?"), color: "yellow", after: ` in${cached ? ` (${cached} cached)` : ""} / ` },
  { value: String(output ?? "?"), color: "yellow", after: ` out${reasoning ? ` (${reasoning} reasoning)` : ""} tokens` },
];
