import type { CompletionUsage } from "openai/resources/completions";

/**
 * USD per 1M tokens, standard tier.
 * Source: https://developers.openai.com/api/docs/pricing (checked 2026-12-13).
 * Prices change; update this table when they do. gpt-6 models are priced higher for long-context
 * requests; these are the short-context rates, which cover every prompt in this project.
 * gpt-5-mini and gpt-5-nano were shut down on 2026-12-11; they stay here to price the results
 * recorded with them.
 */
export const PRICES: Record<string, { input: number; cachedInput: number; output: number }> = {
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "gpt-6.1-terra": { input: 1.0, cachedInput: 0.05, output: 5.0 },
  "gpt-6.2-sol": { input: 2.0, cachedInput: 0.1, output: 10.0 },
  "gpt-5-nano": { input: 0.05, cachedInput: 0.005, output: 0.4 },
  "gpt-5-mini": { input: 0.25, cachedInput: 0.025, output: 2.0 },
  "gpt-5.4-nano": { input: 0.2, cachedInput: 0.02, output: 1.25 },
  "gpt-5.4-mini": { input: 0.75, cachedInput: 0.075, output: 4.5 },
  "gpt-4.1-mini": { input: 0.4, cachedInput: 0.1, output: 1.6 },
  "gpt-4o-mini": { input: 0.15, cachedInput: 0.075, output: 0.6 },
};

/**
 * Cost of one call from provider-reported usage.
 * Cached prompt tokens are billed at the cached rate; reasoning tokens are already inside
 * completion_tokens and billed as output. Returns null for an unpriced hosted model so a
 * missing price never silently shows up as $0.
 */
const priceOf = (model: string) => PRICES[model] ?? PRICES[model.replace(/-\d{4}-\d{2}-\d{2}$/, "")]; // dated snapshots

export function costUSD(model: string, usage: CompletionUsage | undefined, local: boolean): number | null {
  if (local) return 0;
  const price = priceOf(model);
  if (!price || !usage) return null;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  return (
    ((usage.prompt_tokens - cached) * price.input + cached * price.cachedInput + usage.completion_tokens * price.output) /
    1_000_000
  );
}

/**
 * The most a call can cost before it runs, for the budget reservation: the prompt estimated
 * generously from its JSON size (about 3 characters per token, none of it cached) and the full
 * output cap. Null for an unpriced model.
 */
export function maxCostUSD(model: string, prompt: unknown, maxOutputTokens: number): number | null {
  const price = priceOf(model);
  if (!price) return null;
  const promptTokens = Math.ceil(JSON.stringify(prompt ?? "").length / 3);
  return (promptTokens * price.input + maxOutputTokens * price.output) / 1_000_000;
}

/** USD per 1M input tokens for embedding models (same source and date as above). */
export const EMBEDDING_PRICES: Record<string, number> = {
  "text-embedding-3-small": 0.02,
  "text-embedding-3-large": 0.13,
};

export function embeddingCostUSD(model: string, tokens: number, local: boolean): number | null {
  if (local) return 0;
  const price = EMBEDDING_PRICES[model];
  return price === undefined ? null : (tokens * price) / 1_000_000;
}
