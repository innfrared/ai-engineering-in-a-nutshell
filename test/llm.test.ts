import { describe, expect, it } from "vitest";
import { chat } from "../src/lib/llm.ts";
import { costUSD } from "../src/lib/pricing.ts";
import { fakeProvider, say } from "./fake.ts";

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

  it("sends reasoning_effort only when the provider sets one", async () => {
    const { provider, requests } = fakeProvider([say("a"), say("b")], { reasoningEffort: "minimal" });
    await chat(provider, { messages: [{ role: "user", content: "x" }] });
    provider.reasoningEffort = undefined;
    await chat(provider, { messages: [{ role: "user", content: "x" }] });
    expect(requests[0]?.reasoning_effort).toBe("minimal");
    expect(requests[1]).not.toHaveProperty("reasoning_effort");
  });
});

describe("costUSD()", () => {
  const usage = { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, total_tokens: 2_000_000 };
  it("is zero for local models", () => expect(costUSD("qwen3:8b", usage, true)).toBe(0));
  it("is null (not zero) for unpriced hosted models", () => expect(costUSD("mystery", usage, false)).toBeNull());
  it("resolves dated snapshots to the base price", () => expect(costUSD("gpt-5-mini-2025-08-07", usage, false)).toBeCloseTo(2.25));
});
