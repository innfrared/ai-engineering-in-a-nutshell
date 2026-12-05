import { appendFileSync, mkdirSync } from "node:fs";
import type { ChatCompletionStreamParams } from "openai/lib/ChatCompletionStream";
import type { ExtractParsedContentFromParams } from "openai/lib/parser";
import type { ParsedChatCompletion } from "openai/resources/chat/completions";
import type { CompletionUsage } from "openai/resources/completions";
import { env, type Provider } from "./config.ts";
import { costUSD } from "./pricing.ts";

/** Request body minus the fields the provider owns. */
export type ChatParams = Omit<ChatCompletionStreamParams, "model" | "stream_options">;

export interface ChatOptions {
  /** Called with every content token as it streams in. */
  onToken?: (token: string) => void;
  signal?: AbortSignal;
  /** Free-form label written to the trace (e.g. "02-compare/p3"). */
  tag?: string;
}

export interface ChatResult<T> {
  completion: ParsedChatCompletion<T>;
  text: string;
  usage: CompletionUsage | undefined;
  costUSD: number | null;
  /** Time to first streamed delta (content or tool-call arguments). */
  ttftMs: number | null;
  latencyMs: number;
}

export class BudgetExceededError extends Error {}

let spentUSD = 0;
export const spent = () => spentUSD;

/**
 * The single entry point for every model call in this repo.
 *
 * Always streams (so TTFT is measurable and tokens can be shown live), lets the SDK assemble
 * the final completion (content, tool calls, parsed structured output), and records usage,
 * cost and latency for each call in results/traces.jsonl.
 */
export async function chat<P extends ChatParams>(
  p: Provider,
  params: P,
  opts: ChatOptions = {},
): Promise<ChatResult<ExtractParsedContentFromParams<P & { model: string }>>> {
  if (!p.local && spentUSD >= env.BUDGET_USD) {
    throw new BudgetExceededError(`Budget of $${env.BUDGET_USD} reached ($${spentUSD.toFixed(4)} spent)`);
  }

  const started = performance.now();
  let ttftMs: number | null = null;
  let usage: CompletionUsage | undefined;

  const stream = p.client.chat.completions.stream(
    {
      model: p.model,
      ...(p.reasoningEffort && { reasoning_effort: p.reasoningEffort }),
      ...(p.temperature !== undefined && { temperature: p.temperature }),
      ...params,
      // Without this, streamed responses carry no token counts.
      stream_options: { include_usage: true },
    },
    { signal: opts.signal },
  );

  stream.on("chunk", (chunk) => {
    // The final chunk has empty choices and carries usage.
    if (chunk.usage) usage = chunk.usage;
    const delta = chunk.choices[0]?.delta;
    if (ttftMs === null && (delta?.content || delta?.tool_calls?.length)) ttftMs = performance.now() - started;
  });
  if (opts.onToken) stream.on("content.delta", ({ delta }) => opts.onToken?.(delta));

  const completion = await stream.finalChatCompletion();
  const latencyMs = performance.now() - started;
  const cost = costUSD(p.model, usage, p.local);
  spentUSD += cost ?? 0;

  trace({
    tag: opts.tag,
    provider: p.name,
    model: completion.model,
    id: completion.id,
    finishReason: completion.choices[0]?.finish_reason,
    usage,
    costUSD: cost,
    ttftMs,
    latencyMs,
  });

  return {
    completion: completion as ParsedChatCompletion<ExtractParsedContentFromParams<P & { model: string }>>,
    text: completion.choices[0]?.message.content ?? "",
    usage,
    costUSD: cost,
    ttftMs,
    latencyMs,
  };
}

const TRACE_FILE = new URL("../../results/traces.jsonl", import.meta.url);

function trace(record: Record<string, unknown>) {
  if (process.env.VITEST) return;
  mkdirSync(new URL(".", TRACE_FILE), { recursive: true });
  appendFileSync(TRACE_FILE, JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n");
}

export const fmtUSD = (usd: number | null) => (usd === null ? "n/a (unpriced model)" : `$${usd.toFixed(6)}`);
