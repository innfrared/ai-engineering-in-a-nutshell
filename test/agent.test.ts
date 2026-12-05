import { describe, expect, it } from "vitest";
import { runAgent } from "../src/04-tools/agent.ts";
import { makeTimeTool, makeWeatherTool } from "../src/04-tools/tools.ts";
import { callTools, fakeProvider, say } from "./fake.ts";

const fixedNow = () => new Date("2026-12-05T18:30:00Z");
const tools = [makeWeatherTool(), makeTimeTool(fixedNow)];

describe("runAgent()", () => {
  it("runs parallel tool calls and sends every result back before the final answer", async () => {
    const { provider, requests } = fakeProvider([
      callTools({ name: "get_weather", args: { city: "Paris" } }, { name: "get_time", args: { zone: "Asia/Tokyo" } }),
      say("Paris is 8°C with light rain; in Tokyo it is 03:30."),
    ]);

    const r = await runAgent(provider, "Weather in Paris and time in Tokyo?", { tools });

    expect(r.stopReason).toBe("answer");
    expect(r.steps).toBe(2);
    expect(r.toolCalls.map((c) => c.name)).toEqual(["get_weather", "get_time"]);
    expect(r.toolCalls[1]?.result).toMatchObject({ date: "2026-12-06", time: "03:30", utcOffset: "+09:00" });
    // Second request carries the assistant tool_calls message and one tool message per call.
    const second = requests[1]!.messages as { role: string; tool_call_id?: string }[];
    expect(second.filter((m) => m.role === "tool").map((m) => m.tool_call_id)).toEqual(["call_0", "call_1"]);
    expect(requests[0]!.tools.map((t: any) => t.function.name)).toEqual(["get_weather", "get_time"]);
  });

  it("turns tool errors and invalid arguments into tool results the model can recover from", async () => {
    const { provider, requests } = fakeProvider([
      callTools({ name: "get_weather", args: { city: "Atlantis" } }, { name: "get_time", args: { zone: "Mars/Olympus" } }, { name: "get_time", args: { tz: "UTC" } }, { name: "launch_rocket", args: {} }),
      say("Sorry, I couldn't get that."),
    ]);

    const r = await runAgent(provider, "?", { tools });

    expect(r.toolCalls.map((c) => c.error)).toEqual([
      expect.stringContaining('No weather data for "Atlantis"'),
      expect.stringContaining("not a valid IANA time zone"),
      expect.stringContaining("Invalid arguments"),
      'Unknown tool "launch_rocket".',
    ]);
    const toolMsgs = (requests[1]!.messages as { role: string; content: string }[]).filter((m) => m.role === "tool");
    expect(toolMsgs.every((m) => JSON.parse(m.content).error)).toBe(true);
  });

  it("answers directly when no tool is needed", async () => {
    const { provider } = fakeProvider([say("4")]);
    const r = await runAgent(provider, "2+2?", { tools });
    expect(r).toMatchObject({ answer: "4", steps: 1, toolCalls: [], stopReason: "answer" });
  });

  it("stops after maxSteps if the model keeps calling tools", async () => {
    const loop = () => callTools({ name: "get_weather", args: { city: "Paris" } });
    const { provider } = fakeProvider([loop(), loop(), loop()]);
    const r = await runAgent(provider, "?", { tools, maxSteps: 3 });
    expect(r).toMatchObject({ stopReason: "max_steps", steps: 3, answer: "" });
    expect(r.toolCalls).toHaveLength(3);
  });
});
