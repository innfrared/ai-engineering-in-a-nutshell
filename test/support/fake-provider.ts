import OpenAI from "openai";
import type { ChatCompletionChunk } from "openai/resources/chat/completions";
import type { Provider } from "../../src/llm/provider.ts";

type Delta = ChatCompletionChunk.Choice.Delta;
export interface Turn {
  deltas: Delta[];
  finish?: ChatCompletionChunk.Choice["finish_reason"];
  usage?: { prompt_tokens: number; completion_tokens: number; cached?: number };
}

/** A text reply split into a few streamed deltas. */
export const say = (text: string, usage?: Turn["usage"]): Turn => ({
  deltas: text.match(/.{1,4}/gs)!.map((content) => ({ content })),
  usage,
});

/** A reply that calls the given tools (arguments streamed in two pieces, like real providers). */
export const callTools = (...calls: { name: string; args: object }[]): Turn => ({
  finish: "tool_calls",
  deltas: calls.flatMap((c, index) => {
    const json = JSON.stringify(c.args);
    const half = Math.ceil(json.length / 2);
    return [
      { tool_calls: [{ index, id: `call_${index}`, type: "function" as const, function: { name: c.name, arguments: json.slice(0, half) } }] },
      { tool_calls: [{ index, function: { arguments: json.slice(half) } }] },
    ];
  }),
});

/**
 * A real OpenAI client whose fetch replays scripted SSE turns, so tests exercise the SDK's
 * actual stream parsing and accumulation with no network. `requests` records every body sent.
 */
export function fakeProvider(turns: Turn[] | ((request: Record<string, any>) => Turn), over: Partial<Provider> = {}) {
  const requests: Record<string, any>[] = [];
  const fetch = async (_url: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    const turn = typeof turns === "function" ? turns(requests.at(-1)!) : turns.shift();
    if (!turn) throw new Error("fakeProvider: no scripted turn left");
    const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: "fake-model" };
    const chunks: object[] = [
      ...turn.deltas.map((delta, i) => ({ ...base, choices: [{ index: 0, delta: i === 0 ? { role: "assistant", ...delta } : delta, finish_reason: null }] })),
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: turn.finish ?? "stop" }] },
    ];
    if (turn.usage) {
      const { prompt_tokens, completion_tokens, cached = 0 } = turn.usage;
      chunks.push({ ...base, choices: [], usage: { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens, prompt_tokens_details: { cached_tokens: cached } } });
    }
    const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
  const provider: Provider = {
    name: "hosted",
    model: "gpt-5-mini",
    client: new OpenAI({ apiKey: "test", fetch, maxRetries: 0 }),
    local: false,
    ...over,
  };
  return { provider, requests };
}
