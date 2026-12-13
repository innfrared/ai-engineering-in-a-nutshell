import { ChatCompletionStream, type ChatCompletionStreamParams } from "openai/lib/ChatCompletionStream";
import type { ChatCompletion } from "openai/resources/chat/completions";
import type { CompletionUsage } from "openai/resources/completions";
import { recordSpend, reserveSpend } from "./budget.ts";
import { costUSD, maxCostUSD } from "./pricing.ts";
import type { Provider } from "./provider.ts";
import { traceLangfuse } from "./langfuse.ts";
import { writeTrace } from "./trace.ts";

/** Request body without the fields owned by the provider or by this module. */
export type ChatParams = Omit<ChatCompletionStreamParams, "model" | "stream_options">;

/** Output cap for calls that set none. Reasoning tokens count towards it, so it leaves room for thinking. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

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
  const startTime = new Date();
  const started = performance.now();
  let ttftMs: number | null = null;
  let usage: CompletionUsage | undefined;

  // OpenAI's current models take max_completion_tokens and reject max_tokens; Ollama ignores
  // max_completion_tokens and only honours max_tokens. Callers use the OpenAI name. Every call is
  // capped, so a model caught in a repetition loop stops instead of generating forever.
  const { max_completion_tokens: maxOutput = DEFAULT_MAX_OUTPUT_TOKENS, ...rest } = params;
  const request = {
    model: provider.model,
    ...(provider.reasoningEffort && { reasoning_effort: provider.reasoningEffort }),
    ...(provider.temperature !== undefined && { temperature: provider.temperature }),
    ...rest,
    ...(provider.local ? { max_tokens: maxOutput } : { max_completion_tokens: maxOutput }),
    stream: true as const,
    // Streamed responses only carry token counts when this is set.
    stream_options: { include_usage: true },
  };
  // Paid calls reserve their worst-case cost first, so calls in flight cannot overshoot the budget together.
  const release = provider.local ? undefined : reserveSpend(maxCostUSD(provider.model, [rest.messages, rest.tools], maxOutput ?? DEFAULT_MAX_OUTPUT_TOKENS) ?? 0);
  let streamed = false;
  const attempt = async () => {
    const response = await provider.client.chat.completions.create(request, { signal: options.signal });
    // Accumulating without the request params assembles content and tool calls but skips the SDK's
    // automatic JSON parsing of structured output and strict tool arguments (see above).
    const stream = ChatCompletionStream.fromReadableStream(response.toReadableStream());
    stream.on("chunk", (chunk) => {
      // Usage arrives in a final chunk with no choices.
      if (chunk.usage) usage = chunk.usage;
      const delta = chunk.choices[0]?.delta;
      if (ttftMs === null && (delta?.content || delta?.tool_calls?.length)) ttftMs = performance.now() - started;
    });
    stream.on("content.delta", ({ delta }) => {
      streamed = true;
      options.onToken?.(delta);
    });
    return stream.finalChatCompletion();
  };

  let completion;
  try {
    completion = await attempt();
  } catch (e) {
    // Ollama under parallel load occasionally ends a stream without a finish reason. Retry once,
    // unless tokens already reached a live listener, which would then see them twice.
    if (!/missing finish_reason/.test((e as Error).message) || (streamed && options.onToken)) {
      release?.();
      throw e;
    }
    ttftMs = null;
    usage = undefined;
    completion = await attempt().finally(release);
  }
  release?.();
  const latencyMs = performance.now() - started;
  const cost = costUSD(provider.model, usage, provider.local);
  recordSpend(cost ?? 0);

  writeTrace({
    tag: options.tag,
    provider: provider.name,
    model: completion.model,
    id: completion.id,
    finishReason: completion.choices[0]?.finish_reason,
    ...(request.reasoning_effort && { reasoningEffort: request.reasoning_effort }),
    usage,
    costUSD: cost,
    ttftMs,
    latencyMs,
  });
  traceLangfuse({
    name: options.tag ?? "chat",
    kind: "generation",
    startTime,
    ...(ttftMs !== null && { completionStartTime: new Date(startTime.getTime() + ttftMs) }),
    model: completion.model,
    // What was sent: a call's own reasoning_effort or temperature overrides the provider default.
    modelParameters: {
      ...(maxOutput !== null && { max_tokens: maxOutput }),
      ...(request.reasoning_effort && { reasoning_effort: request.reasoning_effort }),
      ...(request.temperature != null && { temperature: request.temperature }),
    },
    input: rest.tools ? { messages: rest.messages, tools: rest.tools } : rest.messages,
    output: completion.choices[0]?.message,
    ...(usage && {
      usageDetails: {
        input: usage.prompt_tokens,
        output: usage.completion_tokens,
        total: usage.total_tokens,
        ...(usage.prompt_tokens_details?.cached_tokens && { input_cached_tokens: usage.prompt_tokens_details.cached_tokens }),
        ...(usage.completion_tokens_details?.reasoning_tokens && { output_reasoning_tokens: usage.completion_tokens_details.reasoning_tokens }),
      },
    }),
    ...(cost !== null && { costDetails: { total: cost } }),
    metadata: { provider: provider.name, id: completion.id, finishReason: completion.choices[0]?.finish_reason },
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
