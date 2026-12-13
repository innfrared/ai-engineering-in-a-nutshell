import type { KnowledgeProvider } from "../memory/chat-service.ts";
import { questionWithSources } from "./prompt.ts";
import { DEFAULT_RETRIEVAL, type Retrieve, type RetrievalOptions } from "./retriever.ts";
import { toSources } from "./sources.ts";

/**
 * Plugs retrieval into the chat service behind POST /chat. For each turn the chat service calls
 * `retrieve` with the question and the recent turns, so follow-ups can be resolved before
 * searching, then `render` to place the numbered sources in the final user message. The memory
 * layer never needs to know what a source is.
 */
export function createKnowledge(retrieve: Retrieve, options: { baseUrl: string; retrieval?: RetrievalOptions }): KnowledgeProvider {
  return {
    async retrieve(question, history) {
      const r = await retrieve(question, history, options.retrieval ?? DEFAULT_RETRIEVAL);
      return { sources: toSources(r.hits, options.baseUrl), queries: r.queries, costUSD: r.costUSD };
    },
    render: questionWithSources,
  };
}
