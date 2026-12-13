import { type BaseDocumentCompressor } from "@langchain/core/retrievers/document_compressors";
import { BaseRetriever, type BaseRetrieverInput } from "@langchain/core/retrievers";
import { Document } from "@langchain/core/documents";
import type { Embedder } from "../embeddings/embedder.ts";
import { rerank, type Reranker } from "../rag/reranker.ts";
import type { VectorStore } from "../retrieval/store.ts";
import type { SearchHit, SearchMode } from "../retrieval/types.ts";

export interface DocsRetrieverInput extends BaseRetrieverInput {
  embedder: Embedder;
  store: VectorStore;
  collection: string;
  k: number;
  mode: SearchMode;
}

const toDocument = (h: SearchHit) => new Document({ pageContent: h.text, metadata: { id: h.id, docPath: h.docPath, title: h.title, section: h.section, headings: h.headings, score: h.score } });
const toHit = (d: Document): SearchHit => ({ id: d.metadata.id, docPath: d.metadata.docPath, title: d.metadata.title, section: d.metadata.section, headings: d.metadata.headings, text: d.pageContent, score: d.metadata.score ?? 0 });

/**
 * LangChain retriever over the existing index. Writing a BaseRetriever is LangChain's extension
 * point for a store it has no integration for; here the table layout and hybrid SQL are our own.
 */
export class DocsRetriever extends BaseRetriever {
  lc_namespace = ["llm_fundamentals", "retrievers"];
  readonly #input: DocsRetrieverInput;

  constructor(input: DocsRetrieverInput) {
    super(input);
    this.#input = input;
  }

  async _getRelevantDocuments(query: string): Promise<Document[]> {
    const { embedder, store, collection, k, mode } = this.#input;
    const { vectors } = await embedder.embed([query], "langchain.retrieve");
    const hits = await store.search(collection, { vector: vectors[0]!, text: query, k, mode });
    return hits.map(toDocument);
  }
}

/** The local cross-encoder as a LangChain document compressor, for ContextualCompressionRetriever. */
export class CrossEncoderCompressor implements BaseDocumentCompressor {
  readonly #reranker: Reranker;
  readonly #topK: number;

  constructor(reranker: Reranker, topK: number) {
    this.#reranker = reranker;
    this.#topK = topK;
  }

  async compressDocuments(documents: Document[], query: string): Promise<Document[]> {
    // MultiQueryRetriever may return the same chunk from several queries.
    const unique = [...new Map(documents.map((d) => [d.metadata.id as string, d])).values()];
    return (await rerank(this.#reranker, query, unique.map(toHit), this.#topK)).map(toDocument);
  }
}
