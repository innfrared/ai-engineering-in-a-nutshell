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

/** The Responses API stream for one scripted turn: text deltas or function calls, then the final response. */
function responsesEvents(turn: Turn): object[] {
  const text = turn.deltas.map((d) => d.content ?? "").join("");
  const calls = new Map<number, { call_id: string; name: string; arguments: string }>();
  for (const d of turn.deltas)
    for (const c of d.tool_calls ?? []) {
      const call = calls.get(c.index) ?? { call_id: c.id ?? `call_${c.index}`, name: c.function?.name ?? "", arguments: "" };
      call.arguments += c.function?.arguments ?? "";
      calls.set(c.index, call);
    }
  const events: object[] = [];
  const output: object[] = [];
  if (text) {
    const message = { id: "msg_fake", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
    events.push({ type: "response.output_item.added", output_index: 0, item: { ...message, content: [] } });
    for (const d of turn.deltas) if (d.content) events.push({ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_fake", delta: d.content });
    events.push({ type: "response.output_item.done", output_index: 0, item: message });
    output.push(message);
  }
  for (const call of calls.values()) {
    const item = { id: `fc_${call.call_id}`, type: "function_call", status: "completed", ...call };
    const output_index = output.length;
    events.push({ type: "response.output_item.added", output_index, item: { ...item, arguments: "" } });
    events.push({ type: "response.function_call_arguments.delta", output_index, item_id: item.id, delta: call.arguments });
    events.push({ type: "response.output_item.done", output_index, item });
    output.push(item);
  }
  const usage = turn.usage && {
    input_tokens: turn.usage.prompt_tokens,
    output_tokens: turn.usage.completion_tokens,
    total_tokens: turn.usage.prompt_tokens + turn.usage.completion_tokens,
    input_tokens_details: { cached_tokens: turn.usage.cached ?? 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  };
  const response = { id: "resp_fake", object: "response", created_at: 0, model: "fake-model", status: "completed", output, usage: usage ?? null };
  return [{ type: "response.created", response: { ...response, status: "in_progress", output: [] } }, ...events, { type: "response.completed", response }].map((e, i) => ({ ...e, sequence_number: i }));
}

/** The Chat Completions stream for one scripted turn. */
function chatChunks(turn: Turn): object[] {
  const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: "fake-model" };
  const chunks: object[] = [
    ...turn.deltas.map((delta, i) => ({ ...base, choices: [{ index: 0, delta: i === 0 ? { role: "assistant", ...delta } : delta, finish_reason: null }] })),
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: turn.finish ?? "stop" }] },
  ];
  if (turn.usage) {
    const { prompt_tokens, completion_tokens, cached = 0 } = turn.usage;
    chunks.push({ ...base, choices: [], usage: { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens, prompt_tokens_details: { cached_tokens: cached } } });
  }
  return chunks;
}

/**
 * A real OpenAI client whose fetch replays scripted SSE turns, so tests exercise the SDK's
 * actual stream parsing and accumulation with no network. The same turns serve the Chat
 * Completions and the Responses API, by request URL. `requests` records every body sent.
 */
export function fakeProvider(turns: Turn[] | ((request: Record<string, any>) => Turn), over: Partial<Provider> = {}) {
  const requests: Record<string, any>[] = [];
  const fetch = async (url: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    const turn = typeof turns === "function" ? turns(requests.at(-1)!) : turns.shift();
    if (!turn) throw new Error("fakeProvider: no scripted turn left");
    const responses = String(url).endsWith("/responses");
    const events = responses ? responsesEvents(turn) : chatChunks(turn);
    const body = events.map((e) => (responses ? `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n` : `data: ${JSON.stringify(e)}\n\n`)).join("") + (responses ? "" : "data: [DONE]\n\n");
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
