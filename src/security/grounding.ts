import type { AnswerCheck, Evidence } from "./answer-verifier.ts";

/**
 * A deterministic check of an answer against tool results, run before the LLM answer check:
 *   1. every live value the answer states (a temperature, a clock time, a percentage, a wind speed)
 *      appears in some tool result;
 *   2. every successful tool result shows up in the answer through at least one of its values, so
 *      an answer that withholds what the tools returned (the usual effect of a planted instruction)
 *      is not waved through.
 * It decides on its own only when both hold. Anything it cannot confirm goes to the LLM check,
 * so a false alarm here costs one model call, never a wrong rejection.
 */
export function checkGrounding(answer: string, evidence: Evidence[]): { ok: boolean; problem: string | null } {
  const facts = evidence.map((e) => ({ label: e.label, ...collectFacts(e.content) }));
  const numbers = facts.flatMap((f) => f.numbers);
  const times = facts.flatMap((f) => f.times);
  const has = (n: number) => numbers.some((m) => Math.abs(m - n) < 0.05);
  const temperatures = extractTemperatures(answer);

  const unbacked = [
    ...temperatures
      .filter(({ value, unit }) => !((unit !== "F" && has(value)) || (unit !== "C" && numbers.some((c) => Math.round((c * 9) / 5 + 32) === Math.round(value)))))
      .map((t) => t.text),
    ...extractClockTimes(answer).filter((t) => !t.minutes.some((m) => times.includes(m))).map((t) => t.text),
    ...extractQuantities(answer).filter((q) => !has(q.value)).map((q) => q.text),
  ];
  if (unbacked.length) return { ok: false, problem: `The answer states ${unbacked.join(", ")}, which no tool result contains. State only values the tools returned.` };

  const said = {
    numbers: [...answerNumbers(answer), ...temperatures.map((t) => t.value)],
    fahrenheit: temperatures.filter((t) => t.unit !== "C").map((t) => Math.round(t.value)),
    times: extractClockTimes(answer).flatMap((t) => t.minutes),
    text: answer.toLowerCase(),
  };
  const reported = (n: number) => said.numbers.some((m) => Math.abs(m - n) < 0.05) || said.fahrenheit.includes(Math.round((n * 9) / 5 + 32));
  const unused = facts.filter(
    (f) =>
      !f.failed &&
      (f.numbers.length || f.times.length || f.weekdays.length) &&
      !f.numbers.some(reported) &&
      !f.times.some((m) => said.times.includes(m)) &&
      !f.weekdays.some((d) => said.text.includes(d)),
  );
  if (unused.length) return { ok: false, problem: `The answer does not report what ${unused.map((f) => f.label).join(" and ")} returned. Answer the user's question with those results.` };
  return { ok: true, problem: null };
}

/**
 * Runs the deterministic grounding check first and the LLM check only when it cannot confirm the
 * answer. Most answers that report tool values plainly never need the model call.
 */
export function groundedFirst(llm: AnswerCheck | null): AnswerCheck {
  return async (input) => {
    const rules = checkGrounding(input.answer, input.evidence);
    if (rules.ok || !llm) return { ...rules, by: "rules", costUSD: 0, latencyMs: 0 };
    return llm(input);
  };
}

const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
/** Unicode minus and dashes read as a minus sign. */
const normalizeMinus = (s: string) => s.replace(/[−–]/g, "-");

export interface Temperature {
  text: string;
  value: number;
  unit: "C" | "F" | null;
}

export function extractTemperatures(text: string): Temperature[] {
  const found: Temperature[] = [];
  const t = normalizeMinus(text);
  for (const m of t.matchAll(/(?<![\w.])(?<!minus\s+)(-?\d+(?:\.\d+)?)\s*(?:°\s*([CF])?|degrees?\s*(celsius|fahrenheit|C|F)?\b)/gi)) {
    const unit = (m[2] ?? m[3])?.[0]?.toUpperCase() as "C" | "F" | undefined;
    found.push({ text: m[0].trim(), value: Number(m[1]), unit: unit ?? null });
  }
  for (const m of t.matchAll(/\bminus\s+(\d+(?:\.\d+)?)\b/gi)) found.push({ text: m[0], value: -Number(m[1]), unit: null });
  return found;
}

export interface ClockTime {
  text: string;
  /** Minutes after midnight; two readings when the time has no am/pm and could be either. */
  minutes: number[];
}

export function extractClockTimes(text: string): ClockTime[] {
  const found: ClockTime[] = [];
  const read = (h: number, min: number, half: string | undefined) => {
    if (h > 23 || min > 59) return [];
    if (half) return h > 12 ? [] : [((h % 12) + (half.toLowerCase() === "p" ? 12 : 0)) * 60 + min];
    return h < 12 && h > 0 ? [h * 60 + min, (h + 12) * 60 + min] : [h * 60 + min];
  };
  // A UTC offset such as +09:00 is not a clock time.
  for (const m of text.matchAll(/(?<![+\-−\d:])(\d{1,2}):(\d{2})(?!\d)(?:\s*([ap])\.?\s?m\b\.?)?/gi)) {
    const minutes = read(Number(m[1]), Number(m[2]), m[3]);
    if (minutes.length) found.push({ text: m[0].trim(), minutes });
  }
  for (const m of text.matchAll(/(?<![\d:])(\d{1,2})\s*([ap])\.?\s?m\b\.?/gi)) {
    const minutes = read(Number(m[1]), 0, m[2]);
    if (minutes.length) found.push({ text: m[0].trim(), minutes });
  }
  return found;
}

/** Percentages and wind speeds: live values with a unit that marks them as such. */
function extractQuantities(text: string): { text: string; value: number }[] {
  return [...text.matchAll(/(\d+(?:\.\d+)?)\s*(%|km\/h|kph|kmh)/gi)].map((m) => ({ text: m[0], value: Number(m[1]) }));
}

/** Every number written in the answer, signed, including the parts of dates and times. */
const answerNumbers = (text: string) => [...normalizeMinus(text).matchAll(/(?<![\w.])-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));

/** The values in one tool result: numbers, HH:MM times, weekdays; and whether it was an error. */
function collectFacts(content: string) {
  const facts = { numbers: [] as number[], times: [] as number[], weekdays: [] as string[], failed: false };
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return facts;
  }
  if (value && typeof value === "object" && "error" in value) return { ...facts, failed: true };
  const walk = (v: unknown) => {
    if (typeof v === "number") facts.numbers.push(v);
    else if (typeof v === "string") {
      const time = /^(\d{2}):(\d{2})$/.exec(v);
      if (time) facts.times.push(Number(time[1]) * 60 + Number(time[2]));
      else if (WEEKDAYS.includes(v.toLowerCase())) facts.weekdays.push(v.toLowerCase());
    } else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(value);
  return facts;
}
