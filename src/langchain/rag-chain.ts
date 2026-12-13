import { ContextualCompressionRetriever } from "@langchain/classic/retrievers/contextual_compression";
import { MultiQueryRetriever } from "@langchain/classic/retrievers/multi_query";
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import type { Document } from "@langchain/core/documents";
import type { BaseLanguageModelInterface } from "@langchain/core/language_models/base";
import { StringOutputParser } from "@langchain/core/output_parsers";
import { ChatPromptTemplate } from "@langchain/core/prompts";
import type { BaseRetrieverInterface } from "@langchain/core/retrievers";
import { RunnablePassthrough, RunnableSequence, type RunnableConfig } from "@langchain/core/runnables";
import type { LLMResult } from "@langchain/core/outputs";
import type { ChatOpenAI } from "@langchain/openai";
import type { Embedder } from "../embeddings/embedder.ts";
import { costUSD } from "../llm/pricing.ts";
import { ragSystemPrompt } from "../rag/prompt.ts";
import type { Reranker } from "../rag/reranker.ts";
import { documentUrl, type Source } from "../rag/sources.ts";
import type { VectorStore } from "../retrieval/store.ts";
import { CrossEncoderCompressor, DocsRetriever } from "./retriever.ts";

export interface LangChainRetrievalOptions {
  k: number;
  /** ContextualCompressionRetriever with the cross-encoder. */
  rerank: boolean;
  /** MultiQueryRetriever: the LLM writes alternative phrasings and the results are combined. */
  multiQuery: boolean;
  candidates: number;
}

/** Retriever pipeline from LangChain building blocks, mirroring the hand-written variants. */
export function buildRetriever(
  deps: { embedder: Embedder; store: VectorStore; collection: string; reranker: Reranker; llm: BaseLanguageModelInterface },
  options: LangChainRetrievalOptions,
): BaseRetrieverInterface {
  const needsPool = options.rerank || options.multiQuery;
  let retriever: BaseRetrieverInterface = new DocsRetriever({ embedder: deps.embedder, store: deps.store, collection: deps.collection, k: needsPool ? options.candidates : options.k, mode: "hybrid" });
  if (options.multiQuery) retriever = MultiQueryRetriever.fromLLM({ llm: deps.llm, retriever, queryCount: 3 });
  if (options.rerank) retriever = new ContextualCompressionRetriever({ baseRetriever: retriever, baseCompressor: new CrossEncoderCompressor(deps.reranker, options.k) });
  return retriever;
}

const toSources = (documents: Document[], baseUrl: string): Source[] =>
  documents.slice(0, 50).map((d, i) => ({ n: i + 1, id: d.metadata.id, section: d.metadata.section, docPath: d.metadata.docPath, title: d.metadata.title, headings: d.metadata.headings, text: d.pageContent, url: documentUrl(d.metadata.docPath, baseUrl) }));

const ragPrompt = (topic: string) =>
  ChatPromptTemplate.fromMessages([
    ["system", ragSystemPrompt(topic)],
    ["human", "<sources>\n{sources}\n</sources>\n\nQuestion: {question}"],
  ]);

/**
 * question → { sources, answer } as an LCEL pipeline: retrieve, number the sources, prompt, model,
 * parse to text. The prompt is the same as the hand-written pipeline's, so differences in results
 * come from retrieval and orchestration.
 */
export function buildRagChain(retriever: BaseRetrieverInterface, llm: ChatOpenAI, options: { baseUrl: string; topic: string; topK?: number }) {
  return RunnableSequence.from([
    // Forward the run config so callbacks and tracing reach the retriever's own LLM calls.
    RunnablePassthrough.assign({
      sources: async (input: Record<string, unknown>, config?: RunnableConfig) =>
        toSources(await retriever.invoke(String(input.question), config), options.baseUrl).slice(0, options.topK ?? 50),
    }),
    RunnablePassthrough.assign({
      answer: RunnableSequence.from([
        ({ question, sources }: { question: string; sources: Source[] }) => ({ question, sources: sources.map((s) => `[${s.n}] ${s.text}`).join("\n\n") }),
        ragPrompt(options.topic),
        llm,
        new StringOutputParser(),
      ]),
    }),
  ]).withConfig({ runName: "langchain-rag" });
}

/** Sums token usage and cost over every LLM call in a run, including ones inside retrievers. */
export class UsageCollector extends BaseCallbackHandler {
  name = "usage-collector";
  calls = 0;
  inputTokens = 0;
  outputTokens = 0;
  costUSD = 0;

  readonly #model: string;

  constructor(model: string) {
    super();
    this.#model = model;
  }

  override async handleLLMEnd(output: LLMResult): Promise<void> {
    const usage = (output.generations[0]?.[0] as { message?: { usage_metadata?: { input_tokens: number; output_tokens: number; input_token_details?: { cache_read?: number } } } })?.message?.usage_metadata;
    if (!usage) return;
    this.calls++;
    this.inputTokens += usage.input_tokens;
    this.outputTokens += usage.output_tokens;
    this.costUSD +=
      costUSD(this.#model, { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens, total_tokens: usage.input_tokens + usage.output_tokens, prompt_tokens_details: { cached_tokens: usage.input_token_details?.cache_read ?? 0 } }, false) ?? 0;
  }
}
