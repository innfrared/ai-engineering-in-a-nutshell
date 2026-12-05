import type { KnowledgeProvider } from "../memory/chat-service.ts";
import { questionWithSources } from "./prompt.ts";
import { DEFAULT_RETRIEVAL, type Retrieve, type RetrievalOptions } from "./retriever.ts";
import { toSources } from "./sources.ts";

/** Connects the retrieval pipeline to the chat service: question in, numbered sources out. */
export function createKnowledge(retrieve: Retrieve, options: { baseUrl: string; retrieval?: RetrievalOptions }): KnowledgeProvider {
  return {
    async retrieve(question, history) {
      const r = await retrieve(question, history, options.retrieval ?? DEFAULT_RETRIEVAL);
      return { sources: toSources(r.hits, options.baseUrl), queries: r.queries, costUSD: r.costUSD };
    },
    render: questionWithSources,
  };
}
