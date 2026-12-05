import OpenAI from "openai";
import { z } from "zod";

const Effort = z.enum(["none", "minimal", "low", "medium", "high"]);
// Empty string in .env means "don't send the parameter" (non-reasoning models reject it).
const optionalEffort = z.preprocess((v) => (v === "" ? undefined : v), Effort.optional());

const Env = z.object({
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: z.url().default("https://api.openai.com/v1"),
  HOSTED_MODEL: z.string().default("gpt-5-mini"),
  HOSTED_REASONING_EFFORT: optionalEffort.default("minimal"),
  // A different model from HOSTED_MODEL so the judge doesn't grade its own answers (self-preference bias).
  JUDGE_MODEL: z.string().default("gpt-5.4-mini"),
  OLLAMA_BASE_URL: z.url().default("http://localhost:11434/v1"),
  LOCAL_MODEL: z.string().default("qwen3:8b"),
  LOCAL_REASONING_EFFORT: optionalEffort.default("none"),
  BUDGET_USD: z.coerce.number().positive().default(0.5),
});

export const env = Env.parse(process.env);

export type ProviderName = "hosted" | "local";

/** Everything a call site needs to talk to one model. Both providers speak the same OpenAI-compatible API. */
export interface Provider {
  name: ProviderName;
  model: string;
  client: OpenAI;
  reasoningEffort?: z.infer<typeof Effort>;
  /** Unset for reasoning models (gpt-5 family), which reject a custom temperature. */
  temperature?: number;
  /** Local inference has no per-token bill; cost is reported as 0 marginal. */
  local: boolean;
}

export function getProvider(name: ProviderName): Provider {
  if (name === "local") {
    return {
      name,
      model: env.LOCAL_MODEL,
      // Ollama ignores the key but the SDK requires one.
      client: new OpenAI({ baseURL: env.OLLAMA_BASE_URL, apiKey: "ollama", timeout: 300_000, maxRetries: 0 }),
      reasoningEffort: env.LOCAL_REASONING_EFFORT,
      // Deterministic decoding; Ollama otherwise uses the model's default (0.6 for qwen3).
      temperature: 0,
      local: true,
    };
  }
  if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set (copy .env.example to .env)");
  return {
    name,
    model: env.HOSTED_MODEL,
    // The SDK already retries 408/409/429/5xx with exponential backoff and honours Retry-After.
    client: new OpenAI({ baseURL: env.OPENAI_BASE_URL, apiKey: env.OPENAI_API_KEY, timeout: 60_000, maxRetries: 2 }),
    reasoningEffort: env.HOSTED_REASONING_EFFORT,
    local: false,
  };
}

export function parseProviderArg(argv: string[], fallback: ProviderName = "local"): ProviderName {
  const i = argv.indexOf("--provider");
  const value = i >= 0 ? argv[i + 1] : fallback;
  if (value !== "hosted" && value !== "local") throw new Error(`--provider must be hosted|local, got ${value}`);
  return value;
}
