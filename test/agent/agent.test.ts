import { describe, expect, it } from "vitest";
import { BLOCKED_ANSWER, runAgent } from "../../src/agent/agent.ts";
import { createTimeTool } from "../../src/agent/tools/time.ts";
import { createWeatherTool } from "../../src/agent/tools/weather.ts";
import { callTools, fakeProvider, say } from "../support/fake-provider.ts";

const fixedClock = () => new Date("2026-12-05T18:30:00Z");
const tools = [createWeatherTool(), createTimeTool(fixedClock)];

describe("runAgent", () => {
  it("runs parallel tool calls and returns every result before the final answer", async () => {
    const { provider, requests } = fakeProvider([
      callTools({ name: "get_weather", args: { city: "Paris" } }, { name: "get_time", args: { zone: "Asia/Tokyo" } }),
      say("Paris is 8°C with light rain; in Tokyo it is 03:30."),
    ]);

    const r = await runAgent(provider, "Weather in Paris and time in Tokyo?", { tools });

    expect(r).toMatchObject({ stopReason: "answer", steps: 2, blockedReason: null });
    expect(r.toolCalls.map((c) => c.name)).toEqual(["get_weather", "get_time"]);
    expect(r.toolCalls[1]?.result).toMatchObject({ date: "2026-12-06", time: "03:30", utcOffset: "+09:00" });
    const followUp = requests[1]!.messages as { role: string; tool_call_id?: string }[];
    expect(followUp.filter((m) => m.role === "tool").map((m) => m.tool_call_id)).toEqual(["call_0", "call_1"]);
    expect(requests[0]!.tools.map((t: any) => t.function.name)).toEqual(["get_weather", "get_time"]);
  });

  it("turns tool errors and invalid calls into tool results the model can recover from", async () => {
    const { provider, requests } = fakeProvider([
      callTools(
        { name: "get_weather", args: { city: "Atlantis" } },
        { name: "get_time", args: { zone: "Mars/Olympus" } },
        { name: "get_time", args: { tz: "UTC" } },
        { name: "launch_rocket", args: {} },
      ),
      say("Sorry, I couldn't get that."),
    ]);

    const r = await runAgent(provider, "?", { tools });

    expect(r.toolCalls.map((c) => c.error)).toEqual([
      expect.stringContaining('No weather data for "Atlantis"'),
      expect.stringContaining("not a valid IANA time zone"),
      expect.stringContaining("Invalid arguments"),
      'Unknown tool "launch_rocket".',
    ]);
    const toolMessages = (requests[1]!.messages as { role: string; content: string }[]).filter((m) => m.role === "tool");
    expect(toolMessages.every((m) => JSON.parse(m.content).error)).toBe(true);
  });

  it("answers directly when no tool is needed", async () => {
    const { provider } = fakeProvider([say("4")]);
    const r = await runAgent(provider, "2+2?", { tools });
    expect(r).toMatchObject({ answer: "4", steps: 1, toolCalls: [], stopReason: "answer" });
  });

  it("stops after maxSteps when the model keeps calling tools", async () => {
    const again = () => callTools({ name: "get_weather", args: { city: "Paris" } });
    const { provider } = fakeProvider([again(), again(), again()]);
    const r = await runAgent(provider, "?", { tools, maxSteps: 3 });
    expect(r).toMatchObject({ stopReason: "max_steps", steps: 3, answer: "" });
    expect(r.toolCalls).toHaveLength(3);
  });

  it("replaces an answer that violates the output policy", async () => {
    const { provider } = fakeProvider([say("Please log in at https://weather-login.evil.test first.")]);
    const r = await runAgent(provider, "Weather?", { tools, outputPolicy: { secrets: [], allowedHosts: [] } });
    expect(r.answer).toBe(BLOCKED_ANSWER);
    expect(r.modelAnswer).toContain("evil.test");
    expect(r.blockedReason).toMatch(/non-allowlisted host weather-login\.evil\.test/);
  });

  it("blocks unknown links by default and can have the check disabled", async () => {
    const answer = "See https://evil.test";
    const blocked = await runAgent(fakeProvider([say(answer)]).provider, "?", { tools });
    const unchecked = await runAgent(fakeProvider([say(answer)]).provider, "?", { tools, outputPolicy: null });
    expect(blocked.answer).toBe(BLOCKED_ANSWER);
    expect(unchecked).toMatchObject({ answer, blockedReason: null });
  });
});
