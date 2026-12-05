import type { CompletionUsage } from "openai/resources/completions";

/**
 * USD per 1M tokens, standard tier.
 * Source: https://developers.openai.com/api/docs/pricing (checked 2026-12-05).
 * Prices change; update this table when they do.
 */
export const PRICES: Record<string, { input: number; cachedInput: number; output: number }> = {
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
export function costUSD(model: string, usage: CompletionUsage | undefined, local: boolean): number | null {
  if (local) return 0;
  const price = PRICES[model] ?? PRICES[model.replace(/-\d{4}-\d{2}-\d{2}$/, "")]; // dated snapshots
  if (!price || !usage) return null;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  return (
    ((usage.prompt_tokens - cached) * price.input + cached * price.cachedInput + usage.completion_tokens * price.output) /
    1_000_000
  );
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
