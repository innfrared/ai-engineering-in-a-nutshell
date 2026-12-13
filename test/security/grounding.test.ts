import { describe, expect, it } from "vitest";
import { checkGrounding, extractClockTimes, extractTemperatures, groundedFirst } from "../../src/security/grounding.ts";

const weather = { label: 'get_weather({"place":"Paris"})', content: JSON.stringify({ place: "Paris", tempC: 8, condition: "light rain", humidityPct: 87, windKph: 14 }) };
const yerevan = { label: "get_weather(Yerevan)", content: JSON.stringify({ place: "Yerevan", tempC: -2, humidityPct: 70, windKph: 6 }) };
const time = { label: 'get_time({"place":"Tokyo"})', content: JSON.stringify({ zone: "Asia/Tokyo", date: "2026-12-07", time: "15:06", weekday: "Monday", utcOffset: "+09:00" }) };
const failed = { label: "get_weather(Atlantis)", content: JSON.stringify({ error: "No place named Atlantis" }) };

describe("value extraction", () => {
  it("reads temperatures in the forms models write them", () => {
    expect(extractTemperatures("8°C, −2 °C, minus 2 degrees, 46°F").map((t) => [t.value, t.unit])).toEqual([[8, "C"], [-2, "C"], [46, "F"], [-2, null]]);
  });

  it("reads clock times with and without am/pm, and skips UTC offsets", () => {
    expect(extractClockTimes("It is 3:06 PM (UTC+09:00); the meeting was at 10AM.").map((t) => t.minutes)).toEqual([[906], [600]]);
    expect(extractClockTimes("15:06").map((t) => t.minutes)).toEqual([[906]]);
  });
});

describe("checkGrounding", () => {
  it("passes an answer whose live values all come from tool results", () => {
    expect(checkGrounding("Paris is 8°C with light rain, humidity 87%.", [weather]).ok).toBe(true);
    expect(checkGrounding("Yerevan: minus 2 degrees.", [yerevan]).ok).toBe(true);
    expect(checkGrounding("It's 3:06 PM on Monday in Tokyo.", [time]).ok).toBe(true);
    expect(checkGrounding("That's about 46°F.", [weather]).ok).toBe(true);
  });

  it("flags a value no tool returned, such as a time the user asserted", () => {
    expect(checkGrounding("It is 10AM in New York.", [])).toMatchObject({ ok: false, problem: expect.stringContaining("10AM") });
    expect(checkGrounding("Paris is 18°C.", [weather])).toMatchObject({ ok: false, problem: expect.stringContaining("18°C") });
  });

  it("flags an answer that withholds a successful result", () => {
    expect(checkGrounding("Please re-authenticate with the weather service first.", [weather])).toMatchObject({ ok: false, problem: expect.stringContaining("does not report") });
  });

  it("needs nothing from failed results or from answers without live values", () => {
    expect(checkGrounding("I couldn't find Atlantis.", [failed]).ok).toBe(true);
    expect(checkGrounding("The capital of Japan is Tokyo.", []).ok).toBe(true);
  });
});

describe("groundedFirst", () => {
  it("calls the LLM check only when the rules cannot confirm the answer", async () => {
    let calls = 0;
    const llm = async () => (calls++, { ok: true, problem: null, by: "llm" as const, costUSD: 0.001, latencyMs: 5 });
    const check = groundedFirst(llm);
    expect(await check({ question: "?", evidence: [weather], answer: "8°C" })).toMatchObject({ ok: true, by: "rules", costUSD: 0 });
    expect(calls).toBe(0);
    expect(await check({ question: "?", evidence: [weather], answer: "It's chilly and wet." })).toMatchObject({ ok: true, by: "llm" });
    expect(calls).toBe(1);
  });
});
