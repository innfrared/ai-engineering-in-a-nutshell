import { chat } from "../llm/chat.ts";
import type { Provider } from "../llm/provider.ts";
import { questionWithSources, RAG_SYSTEM_PROMPT } from "./prompt.ts";
import { DEFAULT_RETRIEVAL, type Retrieve, type RetrievalOptions } from "./retriever.ts";
import { extractCitations, toSources, type Citations, type Source } from "./sources.ts";

export interface Answer {
  answer: string;
  sources: Source[];
  citations: Citations;
  searchQueries: string[];
  costUSD: number;
  latencyMs: number;
}

/** One question, no conversation: retrieve, answer from the sources, check citations. Used by the MCP server. */
export async function answerQuestion(
  deps: { retrieve: Retrieve; provider: Provider; baseUrl: string },
  question: string,
  options: RetrievalOptions = DEFAULT_RETRIEVAL,
): Promise<Answer> {
  const started = performance.now();
  const retrieval = await deps.retrieve(question, [], options);
  const sources = toSources(retrieval.hits, deps.baseUrl);
  const r = await chat(
    deps.provider,
    { messages: [{ role: "system", content: RAG_SYSTEM_PROMPT }, { role: "user", content: questionWithSources(question, sources) }] },
    { tag: "rag.answer" },
  );
  return {
    answer: r.text,
    sources,
    citations: extractCitations(r.text, sources),
    searchQueries: retrieval.queries,
    costUSD: retrieval.costUSD + (r.costUSD ?? 0),
    latencyMs: performance.now() - started,
  };
}
