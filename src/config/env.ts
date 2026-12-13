import { z } from "zod";

export const ReasoningEffort = z.enum(["none", "minimal", "low", "medium", "high"]);
export type ReasoningEffort = z.infer<typeof ReasoningEffort>;

/** An empty value means "do not send the parameter" (non-reasoning models reject it). */
const optionalEffort = z.preprocess((v) => (v === "" ? undefined : v), ReasoningEffort.optional());

const Env = z.object({
  /** Default model endpoint for the server, the MCP server, the CLIs and the evals; --provider overrides it. */
  PROVIDER: z.enum(["local", "hosted"]).default("local"),
  /** Who grades answers in the evals. A hosted judge is stronger; a local one is free. */
  JUDGE_PROVIDER: z.enum(["local", "hosted"]).default("local"),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: z.url().default("https://api.openai.com/v1"),
  HOSTED_MODEL: z.string().default("gpt-6-luna"),
  HOSTED_REASONING_EFFORT: optionalEffort.default("none"),
  /** Hosted judge model; a local judge uses LOCAL_MODEL with thinking on. */
  JUDGE_MODEL: z.string().default("gpt-5.4-mini"),
  OLLAMA_BASE_URL: z.url().default("http://localhost:11434/v1"),
  LOCAL_MODEL: z.string().default("qwen3:8b"),
  LOCAL_REASONING_EFFORT: optionalEffort.default("none"),
  BUDGET_USD: z.coerce.number().positive().default(0.5),
  /** JSONL file receiving one record per model call; empty disables tracing. */
  TRACE_FILE: z.string().default("logs/llm-calls.jsonl"),
  /** Also send every model call (prompt, answer, usage, cost, latency) to Langfuse. */
  LANGFUSE_TRACING: z.stringbool().default(false),
  LANGFUSE_BASE_URL: z.url().default("http://localhost:3100"),
  LANGFUSE_PUBLIC_KEY: z.string().default("pk-lf-local"),
  LANGFUSE_SECRET_KEY: z.string().default("sk-lf-local"),

  REDIS_URL: z.url().default("redis://127.0.0.1:6380"),
  PORT: z.coerce.number().int().positive().default(8787),
  /** Most recent turns (user + assistant pairs) kept verbatim in the prompt. */
  MEMORY_WINDOW_TURNS: z.coerce.number().int().positive().default(4),
  /** Hard ceiling on prompt tokens; enforced before every model call. */
  CONTEXT_TOKEN_LIMIT: z.coerce.number().int().positive().default(4000),
  /** Target size of the rolling summary. */
  SUMMARY_TOKEN_LIMIT: z.coerce.number().int().positive().default(300),
  /** Sessions expire after inactivity; long-term facts do not. */
  SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(7 * 24 * 3600),

  DATABASE_URL: z.url().default("postgres://llm:llm@127.0.0.1:5433/llm"),
  QDRANT_URL: z.url().default("http://127.0.0.1:6335"),
  /** Which provider serves embeddings: local (Ollama) is free; hosted uses OpenAI. */
  EMBEDDING_PROVIDER: z.enum(["local", "hosted"]).default("local"),
  EMBEDDING_MODEL: z.string().default("bge-m3"),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(1024),
  /** Collection POST /search uses when the request names none. */
  SEARCH_COLLECTION: z.string().regex(/^[a-z0-9_]+$/).default("react_512"),

  /** Answering from documents (RAG) in POST /chat. */
  RAG_BACKEND: z.enum(["pgvector", "qdrant"]).default("pgvector"),
  RAG_K: z.coerce.number().int().min(1).max(20).default(5),
  /** Public base URL of the corpus, used for citation links. */
  CORPUS_BASE_URL: z.url().default("https://react.dev/"),
  /** What the corpus is about, as prompts and tool descriptions name it. */
  CORPUS_NAME: z.string().min(1).default("React"),
});

export const env = Env.parse(process.env);
