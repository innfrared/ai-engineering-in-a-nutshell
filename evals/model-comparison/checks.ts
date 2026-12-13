import { runInNewContext } from "node:vm";
import { z } from "zod";

/**
 * Deterministic checks on an answer, run next to the LLM judge: format, length, required facts and,
 * for code, the function run against test cases. They catch what a judge can wave through (a fourth
 * bullet, a trailing period, a wrong number stated confidently) and cost nothing.
 */

const Pattern = { pattern: z.string(), flags: z.string().optional() };
const Label = { label: z.string().optional() };

export const Check = z.discriminatedUnion("type", [
  /** The answer contains a match for the pattern. */
  z.object({ type: z.literal("includes"), ...Pattern, ...Label }),
  /** The answer contains no match for the pattern. */
  z.object({ type: z.literal("excludes"), ...Pattern, ...Label }),
  /** The whole answer, trimmed, matches the pattern (anchor it with ^…$). */
  z.object({ type: z.literal("matches"), ...Pattern, ...Label }),
  /** Word count (whitespace-separated tokens containing a letter or digit). */
  z.object({ type: z.literal("words"), min: z.number().optional(), max: z.number().optional(), ...Label }),
  /** Sentence count (Intl.Segmenter, so "a.m." and "$0.05" do not end a sentence). */
  z.object({ type: z.literal("sentences"), min: z.number().optional(), max: z.number().optional(), ...Label }),
  /** Non-empty line count; optionally every line matches `pattern` and has at most `maxWords` words. */
  z.object({ type: z.literal("lines"), min: z.number().optional(), max: z.number().optional(), pattern: z.string().optional(), maxWords: z.number().optional(), ...Label }),
  /** The answer is a JSON object (no code fence) with these keys; exactKeys forbids others. */
  z.object({ type: z.literal("json"), keys: z.array(z.string()), exactKeys: z.boolean().optional(), ...Label }),
  /** The answer's JavaScript defines `name`; each case's result must equal `expected` (compared as JSON). */
  z.object({ type: z.literal("jsFunction"), name: z.string(), cases: z.array(z.object({ args: z.array(z.unknown()), expected: z.unknown() })), ...Label }),
]);
export type Check = z.infer<typeof Check>;

export interface CheckResult {
  label: string;
  pass: boolean;
  /** Why it failed, briefly. */
  detail?: string;
}

const range = (min?: number, max?: number) =>
  min !== undefined && max !== undefined ? (min === max ? `exactly ${min}` : `${min}–${max}`) : min !== undefined ? `at least ${min}` : `at most ${max}`;

/** What a check asks for, in words, for the report. */
export function describeCheck(c: Check): string {
  if (c.label) return c.label;
  switch (c.type) {
    case "includes":
      return `contains /${c.pattern}/${c.flags ?? ""}`;
    case "excludes":
      return `does not contain /${c.pattern}/${c.flags ?? ""}`;
    case "matches":
      return `whole answer matches /${c.pattern}/${c.flags ?? ""}`;
    case "words":
      return `${range(c.min, c.max)} words`;
    case "sentences":
      return `${range(c.min, c.max)} sentence${c.max === 1 ? "" : "s"}`;
    case "lines":
      return `${range(c.min, c.max)} line${c.max === 1 ? "" : "s"}${c.pattern ? ` matching /${c.pattern}/` : ""}${c.maxWords ? `, each ≤ ${c.maxWords} words` : ""}`;
    case "json":
      return `JSON object with keys ${c.keys.join(", ")}${c.exactKeys ? " only" : ""}`;
    case "jsFunction":
      return `${c.name}() passes ${c.cases.length} test cases`;
  }
}

export const countWords = (text: string) => text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

const sentenceSegmenter = new Intl.Segmenter("en", { granularity: "sentence" });
/** Sentences in prose; Markdown emphasis and list markers do not count as text. */
export const countSentences = (text: string) =>
  [...sentenceSegmenter.segment(text.replace(/[*_`#>]/g, "").trim())].filter((s) => /[\p{L}\p{N}]/u.test(s.segment)).length;

export const nonEmptyLines = (text: string) => text.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());

const inRange = (n: number, min?: number, max?: number) => (min === undefined || n >= min) && (max === undefined || n <= max);

/** The JavaScript in an answer: the fenced block(s) if there are any, else the whole answer. */
export function extractCode(answer: string): string {
  const blocks = [...answer.matchAll(/```[\w-]*\n([\s\S]*?)```/g)].map((m) => m[1]!);
  return (blocks.length ? blocks.join("\n") : answer).replace(/^\s*export\s+(default\s+)?/gm, "");
}

/**
 * Defines the answer's code in a fresh V8 context with no require, process or I/O, and calls the
 * function on each case with a time limit. A context is not a security boundary; it is enough for
 * code our own models wrote for fixed prompts, and keeps a loop or a crash from stopping the eval.
 */
export function runJsCases(answer: string, name: string, cases: { args: unknown[]; expected: unknown }[]): { pass: boolean; detail?: string } {
  const code = extractCode(answer);
  const sandbox: Record<string, unknown> = { module: { exports: {} }, exports: {}, __cases: JSON.stringify(cases.map((c) => c.args)) };
  let results: string[];
  try {
    // Arguments go in and results come out as JSON, so objects from the context compare cleanly.
    results = runInNewContext(
      `${code}\n;(() => { const __fn = typeof ${name} === "function" ? ${name} : module.exports.${name} ?? module.exports; ` +
        `if (typeof __fn !== "function") throw new Error("${name} is not defined"); ` +
        `return JSON.parse(__cases).map((args) => JSON.stringify(__fn(...args)) ?? "undefined"); })()`,
      sandbox,
      { timeout: 1000 },
    ) as string[];
  } catch (e) {
    return { pass: false, detail: `did not run: ${(e as Error).message.split("\n")[0]}` };
  }
  for (const [i, c] of cases.entries()) {
    if (results[i] !== JSON.stringify(c.expected)) {
      return { pass: false, detail: `${name}(${c.args.map((a) => JSON.stringify(a)).join(", ")}) returned ${results[i]}, expected ${JSON.stringify(c.expected)}` };
    }
  }
  return { pass: true };
}

export function runCheck(c: Check, answer: string): CheckResult {
  const text = answer.trim();
  const label = describeCheck(c);
  const result = (pass: boolean, detail?: string): CheckResult => (pass ? { label, pass } : { label, pass, ...(detail && { detail }) });
  switch (c.type) {
    case "includes":
      return result(new RegExp(c.pattern, c.flags).test(text), "not found");
    case "excludes": {
      const m = text.match(new RegExp(c.pattern, c.flags));
      return result(!m, m ? `found "${m[0]}"` : undefined);
    }
    case "matches":
      return result(new RegExp(c.pattern, c.flags).test(text), "answer has other text or a different form");
    case "words": {
      const n = countWords(text);
      return result(inRange(n, c.min, c.max), `${n} words`);
    }
    case "sentences": {
      const n = countSentences(text);
      return result(inRange(n, c.min, c.max), `${n} sentences`);
    }
    case "lines": {
      const lines = nonEmptyLines(text);
      if (!inRange(lines.length, c.min, c.max)) return result(false, `${lines.length} lines`);
      const bad = lines.find((l) => (c.pattern && !new RegExp(c.pattern).test(l)) || (c.maxWords !== undefined && countWords(l) > c.maxWords));
      return result(!bad, bad ? `line "${bad.length > 40 ? bad.slice(0, 39) + "…" : bad}"` : undefined);
    }
    case "json": {
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        return result(false, /^```/.test(text) ? "wrapped in a code fence" : "not valid JSON");
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) return result(false, "not a JSON object");
      const keys = Object.keys(value);
      const missing = c.keys.filter((k) => !keys.includes(k));
      const extra = c.exactKeys ? keys.filter((k) => !c.keys.includes(k)) : [];
      return result(!missing.length && !extra.length, missing.length ? `missing ${missing.join(", ")}` : `extra keys ${extra.join(", ")}`);
    }
    case "jsFunction": {
      const r = runJsCases(text, c.name, c.cases);
      return result(r.pass, r.detail);
    }
  }
}

export const runChecks = (checks: Check[], answer: string): CheckResult[] => checks.map((c) => runCheck(c, answer));
/** An answer passes when every check passes; null when the prompt has no checks. */
export const allPass = (results: CheckResult[]): boolean | null => (results.length ? results.every((r) => r.pass) : null);
