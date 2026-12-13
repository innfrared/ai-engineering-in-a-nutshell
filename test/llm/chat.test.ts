import { describe, expect, it } from "vitest";
import { chat } from "../../src/llm/chat.ts";
import { costUSD } from "../../src/llm/pricing.ts";
import { fakeProvider, say } from "../support/fake-provider.ts";

describe("chat()", () => {
  it("streams tokens, captures usage from the final chunk and prices it", async () => {
    const { provider, requests } = fakeProvider([say("Hello there, world", { prompt_tokens: 1000, completion_tokens: 200, cached: 400 })]);
    const tokens: string[] = [];

    const r = await chat(provider, { messages: [{ role: "user", content: "hi" }] }, { onToken: (t) => tokens.push(t) });

    expect(tokens.join("")).toBe("Hello there, world");
    expect(tokens.length).toBeGreaterThan(1);
    expect(r.text).toBe("Hello there, world");
    expect(r.usage?.completion_tokens).toBe(200);
    // gpt-5-mini: 600 fresh × 0.25 + 400 cached × 0.025 + 200 out × 2.00, per 1M
    expect(r.costUSD).toBeCloseTo((600 * 0.25 + 400 * 0.025 + 200 * 2) / 1e6, 12);
    expect(r.ttftMs).not.toBeNull();
    expect(requests[0]).toMatchObject({ model: "gpt-5-mini", stream: true, stream_options: { include_usage: true } });
  });

  it("sends sampling defaults only when the provider sets them", async () => {
    const { provider, requests } = fakeProvider([say("a"), say("b")], { reasoningEffort: "minimal", temperature: 0 });
    await chat(provider, { messages: [{ role: "user", content: "x" }] });
    provider.reasoningEffort = undefined;
    provider.temperature = undefined;
    await chat(provider, { messages: [{ role: "user", content: "x" }] });
    expect(requests[0]).toMatchObject({ reasoning_effort: "minimal", temperature: 0 });
    expect(requests[1]).not.toHaveProperty("reasoning_effort");
    expect(requests[1]).not.toHaveProperty("temperature");
  });

  it("sends the output limit under the name each provider honours", async () => {
    const hosted = fakeProvider([say("a")]);
    await chat(hosted.provider, { messages: [{ role: "user", content: "x" }], max_completion_tokens: 50 });
    expect(hosted.requests[0]).toMatchObject({ max_completion_tokens: 50 });
    expect(hosted.requests[0]).not.toHaveProperty("max_tokens");

    const local = fakeProvider([say("a")], { local: true });
    await chat(local.provider, { messages: [{ role: "user", content: "x" }], max_completion_tokens: 50 });
    expect(local.requests[0]).toMatchObject({ max_tokens: 50 });
    expect(local.requests[0]).not.toHaveProperty("max_completion_tokens");
  });
});

describe("costUSD()", () => {
  const usage = { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, total_tokens: 2_000_000 };
  it("is zero for local models", () => expect(costUSD("qwen3:8b", usage, true)).toBe(0));
  it("is null (not zero) for unpriced hosted models", () => expect(costUSD("mystery", usage, false)).toBeNull());
  it("resolves dated snapshots to the base price", () => expect(costUSD("gpt-5-mini-2025-08-07", usage, false)).toBeCloseTo(2.25));
});
