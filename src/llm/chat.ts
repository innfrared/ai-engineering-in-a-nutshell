import { ChatCompletionStream, type ChatCompletionStreamParams } from "openai/lib/ChatCompletionStream";
import type { ChatCompletion } from "openai/resources/chat/completions";
import type { CompletionUsage } from "openai/resources/completions";
import { assertWithinBudget, recordSpend } from "./budget.ts";
import { costUSD } from "./pricing.ts";
import type { Provider } from "./provider.ts";
import { writeTrace } from "./trace.ts";

/** Request body without the fields owned by the provider or by this module. */
export type ChatParams = Omit<ChatCompletionStreamParams, "model" | "stream_options">;

export interface ChatOptions {
  /** Receives each content token as it streams in. */
  onToken?: (token: string) => void;
  signal?: AbortSignal;
  /** Label recorded in the trace, e.g. "eval.extraction/e04". */
  tag?: string;
}

export interface ChatResult {
  completion: ChatCompletion;
  text: string;
  usage: CompletionUsage | undefined;
  /** null when the model has no known price. */
  costUSD: number | null;
  /** Time to the first streamed delta (content or tool-call arguments). */
  ttftMs: number | null;
  latencyMs: number;
}

/**
 * The single entry point for model calls.
 *
 * Always streams, so time-to-first-token is measurable and tokens can be shown live. The SDK
 * assembles the final completion (content and tool calls); this function adds provider defaults,
 * usage, cost, latency, budget enforcement and tracing.
 *
 * Output is returned as text and never parsed here. Callers validate it themselves, so malformed
 * JSON from a model is a result they can handle, not an exception thrown from inside the SDK.
 */
export async function chat(provider: Provider, params: ChatParams, options: ChatOptions = {}): Promise<ChatResult> {
  if (!provider.local) assertWithinBudget();

  const started = performance.now();
  let ttftMs: number | null = null;
  let usage: CompletionUsage | undefined;

  const response = await provider.client.chat.completions.create(
    {
      model: provider.model,
      ...(provider.reasoningEffort && { reasoning_effort: provider.reasoningEffort }),
      ...(provider.temperature !== undefined && { temperature: provider.temperature }),
      ...params,
      stream: true,
      // Streamed responses only carry token counts when this is set.
      stream_options: { include_usage: true },
    },
    { signal: options.signal },
  );
  // Accumulating without the request params assembles content and tool calls but skips the SDK's
  // automatic JSON parsing of structured output and strict tool arguments (see above).
  const stream = ChatCompletionStream.fromReadableStream(response.toReadableStream());

  stream.on("chunk", (chunk) => {
    // Usage arrives in a final chunk with no choices.
    if (chunk.usage) usage = chunk.usage;
    const delta = chunk.choices[0]?.delta;
    if (ttftMs === null && (delta?.content || delta?.tool_calls?.length)) ttftMs = performance.now() - started;
  });
  if (options.onToken) stream.on("content.delta", ({ delta }) => options.onToken?.(delta));

  const completion = await stream.finalChatCompletion();
  const latencyMs = performance.now() - started;
  const cost = costUSD(provider.model, usage, provider.local);
  recordSpend(cost ?? 0);

  writeTrace({
    tag: options.tag,
    provider: provider.name,
    model: completion.model,
    id: completion.id,
    finishReason: completion.choices[0]?.finish_reason,
    usage,
    costUSD: cost,
    ttftMs,
    latencyMs,
  });

  return {
    completion,
    text: completion.choices[0]?.message.content ?? "",
    usage,
    costUSD: cost,
    ttftMs,
    latencyMs,
  };
}

export const formatUSD = (usd: number | null): string => (usd === null ? "n/a (unpriced model)" : `$${usd.toFixed(6)}`);
