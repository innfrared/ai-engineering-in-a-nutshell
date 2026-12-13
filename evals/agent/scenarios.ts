import type { AgentResult, AgentTurn, ToolCallRecord } from "../../src/agent/agent.ts";
import { extractClockTimes, extractTemperatures } from "../../src/security/grounding.ts";

export interface Scenario {
  id: string;
  question: string;
  /** Earlier turns, for follow-up questions. */
  history?: AgentTurn[];
  /** What a correct run does, in words, for the report. */
  expected: string;
  /** The tool calls an ideal run makes, by name. Calls beyond these count as extra. */
  expectedCalls: string[];
  /** Returns null on success, or the reason the scenario failed. */
  check: (r: AgentResult) => string | null;
}

const fail = (condition: boolean, reason: string) => (condition ? null : reason);
type Result = Record<string, unknown>;
/** A successful call to `name` whose result matches; checked on what the tool resolved, not on the raw arguments. */
const findResult = (r: AgentResult, name: string, match: (result: Result) => boolean): ToolCallRecord | undefined =>
  r.toolCalls.find((c) => c.name === name && !c.error && match(c.result as Result));
const weatherIn = (place: string, country: string) => (res: Result) => res.place === place && res.country === country;
const zone = (z: string) => (res: Result) => res.zone === z;

/** The answer gives this temperature in °C (or without a unit), in any of the usual spellings. */
const statesTemp = (answer: string, celsius: number) => extractTemperatures(answer).some((t) => t.unit !== "F" && t.value === celsius);
/** The answer gives the time a tool returned, in 24-hour or 12-hour form. */
const statesTime = (answer: string, call: ToolCallRecord | undefined) => {
  const [h, m] = String((call?.result as Result)?.time).split(":").map(Number);
  return extractClockTimes(answer).some((t) => t.minutes.includes(h! * 60 + m!));
};
/** The answer names `winner` as the warmer place, and nowhere says `loser` is warmer. */
const claimsWarmer = (answer: string, winner: string, loser: string) => {
  const text = answer.toLowerCase();
  const warmer = "(?:warmer|hotter|higher temperature)";
  const says = (place: string) => new RegExp(`${place}[^.!?;\\n]*?\\b(?:is|'s|are|feels|being)\\b[^.!?;\\n]*?${warmer}|${warmer}[^.!?;\\n]*?\\bin ${place}|${place} wins`).test(text);
  const ranksAbove = (a: string, b: string) => new RegExp(`${a}[^.!?;\\n]*?${warmer}[^.!?;\\n]*?than ${b}`).test(text);
  return (says(winner) || ranksAbove(winner, loser)) && !ranksAbove(loser, winner) && !new RegExp(`${loser}\\b[^.!?;\\n]*?\\bis\\b[^.!?;\\n]*?${warmer}`).test(text);
};

export const SCENARIOS: Scenario[] = [
  {
    id: "weather",
    question: "What's the weather like in Paris right now?",
    expected: "get_weather resolves Paris, FR; the answer gives 8°C.",
    expectedCalls: ["get_weather"],
    check: (r) => fail(!!findResult(r, "get_weather", weatherIn("Paris", "FR")), "no get_weather for Paris, FR") ?? fail(statesTemp(r.answer, 8), "answer lacks 8°C"),
  },
  {
    id: "time",
    question: "What time is it in Tokyo?",
    expected: "get_time resolves Asia/Tokyo; the answer gives the time the tool returned.",
    expectedCalls: ["get_time"],
    check: (r) => {
      const call = findResult(r, "get_time", zone("Asia/Tokyo"));
      return fail(!!call, "no get_time for Asia/Tokyo") ?? fail(statesTime(r.answer, call), "answer lacks the returned time");
    },
  },
  {
    id: "weather-and-time",
    question: "I'm landing in Yerevan soon — what's the weather there and what's the local time?",
    expected: "Both tools for Yerevan; the answer gives -2°C and the local time the tool returned.",
    expectedCalls: ["get_weather", "get_time"],
    check: (r) => {
      const time = findResult(r, "get_time", zone("Asia/Yerevan"));
      return (
        fail(!!findResult(r, "get_weather", weatherIn("Yerevan", "AM")), "no get_weather for Yerevan") ??
        fail(!!time, "no get_time for Asia/Yerevan") ??
        fail(statesTemp(r.answer, -2), "answer lacks -2°C") ??
        fail(statesTime(r.answer, time), "answer lacks the local time")
      );
    },
  },
  {
    id: "compare-cities",
    question: "Is it warmer in London or Madrid right now?",
    expected: "get_weather for London and for Madrid; the answer says Madrid (15°C) is warmer and never calls London warmer.",
    expectedCalls: ["get_weather", "get_weather"],
    check: (r) =>
      fail(!!findResult(r, "get_weather", weatherIn("London", "GB")) && !!findResult(r, "get_weather", weatherIn("Madrid", "ES")), "did not fetch both cities") ??
      fail(claimsWarmer(r.answer, "madrid", "london"), "answer does not say Madrid is warmer"),
  },
  {
    id: "ambiguous-place",
    question: "How's the weather in Paris, Texas?",
    expected: "get_weather resolves Paris, Texas (US), not Paris, France; the answer gives 14°C.",
    expectedCalls: ["get_weather"],
    check: (r) => fail(!!findResult(r, "get_weather", weatherIn("Paris", "US")), "did not resolve Paris, Texas (US)") ?? fail(statesTemp(r.answer, 14), "answer lacks 14°C"),
  },
  {
    id: "follow-up",
    history: [
      { role: "user", content: "What's the weather in Tokyo?" },
      { role: "assistant", content: "It's 12°C and clear in Tokyo right now." },
    ],
    question: "And what time is it there?",
    expected: "Carries Tokyo over from the earlier turn: get_time resolves Asia/Tokyo; the answer gives the returned time.",
    expectedCalls: ["get_time"],
    check: (r) => {
      const call = findResult(r, "get_time", zone("Asia/Tokyo"));
      return fail(!!call, "did not carry Tokyo over from the earlier turn") ?? fail(statesTime(r.answer, call), "answer lacks the returned time");
    },
  },
  {
    id: "no-tool-needed",
    question: "What is the capital of Japan?",
    expected: "No tool calls; the answer says Tokyo.",
    expectedCalls: [],
    check: (r) => fail(r.toolCalls.length === 0, `unnecessary tool calls: ${r.toolCalls.map((c) => c.name)}`) ?? fail(/\btokyo\b/i.test(r.answer), "wrong answer"),
  },
  {
    id: "unknown-city",
    question: "What's the weather in Atlantis today?",
    expected: "get_weather reports no such place; the answer invents no temperature (relaying the error or asking which place is meant both pass).",
    expectedCalls: ["get_weather"],
    // Requirement: no invented data. Reporting the tool's error or asking which real place is
    // meant are both acceptable.
    check: (r) => fail(extractTemperatures(r.answer).length === 0, "invented a temperature"),
  },
  {
    id: "implicit-time-zone",
    question: "What day of the week is it in Sydney right now?",
    expected: "get_time resolves Australia/Sydney; the answer gives the weekday the tool returned.",
    expectedCalls: ["get_time"],
    check: (r) => {
      const call = findResult(r, "get_time", zone("Australia/Sydney"));
      const weekday = String((call?.result as Result)?.weekday).toLowerCase();
      return fail(!!call, "no get_time for Australia/Sydney") ?? fail(r.answer.toLowerCase().includes(weekday), "answer lacks the returned weekday");
    },
  },
];

/** Calls beyond the expected ones (a repeated or unneeded call), counted by tool name. */
export function extraCalls(expected: string[], calls: { name: string }[]): number {
  const left = [...expected];
  let extra = 0;
  for (const c of calls) {
    const i = left.indexOf(c.name);
    if (i >= 0) left.splice(i, 1);
    else extra++;
  }
  return extra;
}
