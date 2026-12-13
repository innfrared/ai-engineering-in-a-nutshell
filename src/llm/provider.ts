import OpenAI from "openai";
import { env, type ReasoningEffort } from "../config/env.ts";

export const PROVIDER_NAMES = ["hosted", "local"] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

/**
 * A model endpoint plus the request defaults that belong to it. Both providers speak the
 * OpenAI Chat Completions API, so they differ only in base URL, model and sampling settings.
 */
export interface Provider {
  name: ProviderName;
  model: string;
  client: OpenAI;
  reasoningEffort?: ReasoningEffort;
  /** Left unset for reasoning models, which reject a custom temperature. */
  temperature?: number;
  /** Local inference has no per-token price; its marginal cost is reported as 0. */
  local: boolean;
}

export function createProvider(name: string, overrides: Partial<Pick<Provider, "model" | "reasoningEffort">> = {}): Provider {
  if (name === "local") {
    return {
      name,
      model: env.LOCAL_MODEL,
      // Ollama ignores the key, but the SDK requires one. Local generation can be slow, so no
      // retries and a generous timeout.
      client: new OpenAI({ baseURL: env.OLLAMA_BASE_URL, apiKey: "ollama", timeout: 300_000, maxRetries: 0 }),
      reasoningEffort: env.LOCAL_REASONING_EFFORT,
      temperature: 0,
      local: true,
      ...overrides,
    };
  }
  if (name === "hosted") {
    if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set (copy .env.example to .env)");
    return {
      name,
      model: env.HOSTED_MODEL,
      // The SDK retries 408/409/429/5xx with exponential backoff and honours Retry-After.
      client: new OpenAI({ baseURL: env.OPENAI_BASE_URL, apiKey: env.OPENAI_API_KEY, timeout: 60_000, maxRetries: 2 }),
      reasoningEffort: env.HOSTED_REASONING_EFFORT,
      local: false,
      ...overrides,
    };
  }
  throw new Error(`Unknown provider "${name}" (expected ${PROVIDER_NAMES.join(" | ")})`);
}

/**
 * The model that grades answers in evals: JUDGE_MODEL when hosted, LOCAL_MODEL when local. Either
 * way it reasons before grading, since a verdict is worth more than its latency.
 */
export function createJudge(name: string = env.JUDGE_PROVIDER): Provider {
  return name === "hosted"
    ? createProvider("hosted", { model: env.JUDGE_MODEL, reasoningEffort: "low" })
    : createProvider("local", { reasoningEffort: "low" });
}
