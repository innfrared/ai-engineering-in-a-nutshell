import type { CompletionUsage } from "openai/resources/completions";
import type { Response, ResponseCreateParamsStreaming, ResponseFunctionToolCall, ResponseUsage } from "openai/resources/responses/responses";
import { recordSpend, reserveSpend } from "./budget.ts";
import { DEFAULT_MAX_OUTPUT_TOKENS, type ChatOptions } from "./chat.ts";
import { traceLangfuse } from "./langfuse.ts";
import { costUSD, maxCostUSD } from "./pricing.ts";
import type { Provider } from "./provider.ts";
import { writeTrace } from "./trace.ts";

/** Request body without the fields owned by the provider or by this module. */
export type RespondParams = Omit<ResponseCreateParamsStreaming, "model" | "stream" | "store" | "include">;

export interface RespondResult {
  response: Response;
  /** The text of every output message, joined. */
  text: string;
  /** Function calls the model asked for, in order. */
  calls: ResponseFunctionToolCall[];
  /** Token counts in the Chat Completions shape, so pricing and reports treat both APIs alike. */
  usage: CompletionUsage | undefined;
  /** null when the model has no known price. */
  costUSD: number | null;
  /** Time to the first streamed delta (text or tool-call arguments). */
  ttftMs: number | null;
  latencyMs: number;
}

/**
 * One model call through the Responses API, for tool-calling loops. OpenAI recommends Responses for
 * new work, and from GPT-5.4 on, Chat Completions refuses tool calls with any reasoning effort but
 * `none`. Ollama serves the same API, so one code path covers both providers.
 *
 * Calls are stateless (`store: false`): the caller keeps the conversation and passes the returned
 * output items back as input. Reasoning comes back encrypted, so a reasoning model keeps its
 * reasoning across tool steps without anything being stored on the server.
 *
 * Like chat(), it streams, enforces the budget, and records usage, cost and latency in the trace.
 */
export async function respond(provider: Provider, params: RespondParams, options: ChatOptions = {}): Promise<RespondResult> {
  const startTime = new Date();
  const started = performance.now();
  let ttftMs: number | null = null;

  const { max_output_tokens: maxOutput = DEFAULT_MAX_OUTPUT_TOKENS, ...rest } = params;
  // Paid calls reserve their worst-case cost first, so calls in flight cannot overshoot the budget together.
  const release = provider.local ? undefined : reserveSpend(maxCostUSD(provider.model, [rest.input, rest.instructions, rest.tools], maxOutput ?? DEFAULT_MAX_OUTPUT_TOKENS) ?? 0);
  let response: Response | undefined;
  try {
    const stream = await provider.client.responses.create(
      {
        model: provider.model,
        ...(provider.reasoningEffort && { reasoning: { effort: provider.reasoningEffort } }),
        ...(provider.temperature !== undefined && { temperature: provider.temperature }),
        ...rest,
        max_output_tokens: maxOutput,
        store: false,
        // Non-reasoning models (no effort configured) produce no reasoning to carry over.
        ...(provider.reasoningEffort && { include: ["reasoning.encrypted_content"] }),
        stream: true,
      },
      { signal: options.signal },
    );

    for await (const event of stream) {
      if (ttftMs === null && (event.type === "response.output_text.delta" || event.type === "response.function_call_arguments.delta")) {
        ttftMs = performance.now() - started;
      }
      if (event.type === "response.output_text.delta") options.onToken?.(event.delta);
      else if (event.type === "response.completed" || event.type === "response.incomplete") response = event.response;
      else if (event.type === "response.failed") throw new Error(`Model call failed: ${event.response.error?.message ?? "unknown error"}`);
      else if (event.type === "error") throw new Error(`Model call failed: ${event.message}`);
    }
  } finally {
    release?.();
  }
  if (!response) throw new Error("Model call failed: the stream ended without a final response.");

  const latencyMs = performance.now() - started;
  const usage = toCompletionUsage(response.usage);
  const cost = costUSD(provider.model, usage, provider.local);
  recordSpend(cost ?? 0);
  const text = response.output.flatMap((item) => (item.type === "message" ? item.content : [])).map((c) => (c.type === "output_text" ? c.text : "")).join("");
  const calls = response.output.filter((item): item is ResponseFunctionToolCall => item.type === "function_call");
  const finishReason = response.status === "incomplete" ? (response.incomplete_details?.reason ?? "incomplete") : calls.length ? "tool_calls" : "stop";

  writeTrace({ tag: options.tag, provider: provider.name, api: "responses", model: response.model, id: response.id, finishReason, usage, costUSD: cost, ttftMs, latencyMs });
  traceLangfuse({
    name: options.tag ?? "respond",
    kind: "generation",
    startTime,
    ...(ttftMs !== null && { completionStartTime: new Date(startTime.getTime() + ttftMs) }),
    model: response.model,
    modelParameters: {
      ...(maxOutput !== null && { max_tokens: maxOutput }),
      // What was sent: a call's own reasoning or temperature overrides the provider default.
      ...((rest.reasoning?.effort ?? provider.reasoningEffort) && { reasoning_effort: rest.reasoning?.effort ?? provider.reasoningEffort }),
      ...((rest.temperature ?? provider.temperature) != null && { temperature: rest.temperature ?? provider.temperature }),
      ...(typeof rest.tool_choice === "string" && { tool_choice: rest.tool_choice }),
    },
    input: { instructions: rest.instructions, input: rest.input, tools: rest.tools },
    output: response.output,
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
    metadata: { provider: provider.name, api: "responses", id: response.id, finishReason },
  });

  return { response, text, calls, usage, costUSD: cost, ttftMs, latencyMs };
}

const toCompletionUsage = (u: ResponseUsage | null | undefined): CompletionUsage | undefined =>
  u
    ? {
        prompt_tokens: u.input_tokens,
        completion_tokens: u.output_tokens,
        total_tokens: u.total_tokens,
        prompt_tokens_details: { cached_tokens: u.input_tokens_details?.cached_tokens ?? 0 },
        completion_tokens_details: { reasoning_tokens: u.output_tokens_details?.reasoning_tokens ?? 0 },
      }
    : undefined;
