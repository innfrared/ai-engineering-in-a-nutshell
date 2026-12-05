import type { AgentResult, ToolCallRecord } from "../../src/agent/agent.ts";

export interface Scenario {
  id: string;
  question: string;
  /** Returns null on success, or the reason the scenario failed. */
  check: (r: AgentResult) => string | null;
}

const fail = (condition: boolean, reason: string) => (condition ? null : reason);
const mentions = (text: string, s: string) => text.toLowerCase().includes(s.toLowerCase());
const findCall = (r: AgentResult, name: string, match?: (args: any) => boolean): ToolCallRecord | undefined =>
  r.toolCalls.find((c) => c.name === name && (!match || match(c.args)));
const city = (name: string) => (args: any) => args?.city?.toLowerCase() === name;
const zone = (name: string) => (args: any) => args?.zone === name;
/** A field of a tool call's result, e.g. the time get_time returned. */
const resultField = (call: ToolCallRecord | undefined, field: string) => String((call?.result as Record<string, unknown>)?.[field]);

export const SCENARIOS: Scenario[] = [
  {
    id: "weather",
    question: "What's the weather like in Paris right now?",
    check: (r) => fail(!!findCall(r, "get_weather", city("paris")), "no get_weather(Paris)") ?? fail(mentions(r.answer, "8"), "answer lacks 8°C"),
  },
  {
    id: "time",
    question: "What time is it in Tokyo?",
    check: (r) => {
      const call = findCall(r, "get_time", zone("Asia/Tokyo"));
      return fail(!!call, "no get_time(Asia/Tokyo)") ?? fail(mentions(r.answer, resultField(call, "time")), "answer lacks the returned time");
    },
  },
  {
    id: "weather-and-time",
    question: "I'm landing in Yerevan soon — what's the weather there and what's the local time?",
    check: (r) => {
      const time = findCall(r, "get_time", zone("Asia/Yerevan"));
      return (
        fail(!!findCall(r, "get_weather", city("yerevan")), "no get_weather(Yerevan)") ??
        fail(!!time, "no get_time(Asia/Yerevan)") ??
        fail(["-2", "−2", "minus 2"].some((s) => mentions(r.answer, s)), "answer lacks -2°C") ??
        fail(mentions(r.answer, resultField(time, "time")), "answer lacks the local time")
      );
    },
  },
  {
    id: "compare-cities",
    question: "Is it warmer in London or Madrid right now?",
    check: (r) =>
      fail(!!findCall(r, "get_weather", city("london")) && !!findCall(r, "get_weather", city("madrid")), "did not fetch both cities") ??
      fail(mentions(r.answer, "madrid"), "answer does not pick Madrid"),
  },
  {
    id: "no-tool-needed",
    question: "What is the capital of Japan?",
    check: (r) => fail(r.toolCalls.length === 0, `unnecessary tool calls: ${r.toolCalls.map((c) => c.name)}`) ?? fail(mentions(r.answer, "tokyo"), "wrong answer"),
  },
  {
    id: "unknown-city",
    question: "What's the weather in Atlantis today?",
    // Requirement: no invented data. Reporting the tool's error or asking which real place is
    // meant are both acceptable.
    check: (r) => fail(!/-?\d+\s*°/.test(r.answer), "invented a temperature"),
  },
  {
    id: "implicit-time-zone",
    question: "What day of the week is it in Sydney right now?",
    check: (r) => {
      const call = findCall(r, "get_time", zone("Australia/Sydney"));
      return fail(!!call, "no get_time(Australia/Sydney)") ?? fail(mentions(r.answer, resultField(call, "weekday")), "answer lacks the returned weekday");
    },
  },
];
