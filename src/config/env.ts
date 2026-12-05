import { z } from "zod";

export const ReasoningEffort = z.enum(["none", "minimal", "low", "medium", "high"]);
export type ReasoningEffort = z.infer<typeof ReasoningEffort>;

/** An empty value means "do not send the parameter" (non-reasoning models reject it). */
const optionalEffort = z.preprocess((v) => (v === "" ? undefined : v), ReasoningEffort.optional());

const Env = z.object({
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: z.url().default("https://api.openai.com/v1"),
  HOSTED_MODEL: z.string().default("gpt-5-mini"),
  HOSTED_REASONING_EFFORT: optionalEffort.default("minimal"),
  JUDGE_MODEL: z.string().default("gpt-5.4-mini"),
  OLLAMA_BASE_URL: z.url().default("http://localhost:11434/v1"),
  LOCAL_MODEL: z.string().default("qwen3:8b"),
  LOCAL_REASONING_EFFORT: optionalEffort.default("none"),
  BUDGET_USD: z.coerce.number().positive().default(0.5),
  /** JSONL file receiving one record per model call; empty disables tracing. */
  TRACE_FILE: z.string().default("logs/llm-calls.jsonl"),
});

export const env = Env.parse(process.env);
