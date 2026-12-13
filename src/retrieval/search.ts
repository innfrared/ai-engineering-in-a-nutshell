import type { Embedder } from "../embeddings/embedder.ts";
import type { Backend, VectorStore } from "./store.ts";
import type { SearchFilter, SearchHit, SearchMode } from "./types.ts";

export interface SearchRequest {
  query: string;
  collection: string;
  k: number;
  mode: SearchMode;
  backend: Backend;
  filter?: SearchFilter;
  distinctDocuments?: boolean;
}

export interface SearchResult {
  hits: SearchHit[];
  timings: { embedMs: number; searchMs: number };
}

export class UnknownBackendError extends Error {}

/**
 * The query side of retrieval, behind POST /search and the MCP search_documents tool: embeds the
 * query once with the same model used at ingestion, then runs it on the chosen backend in vector
 * or hybrid mode. Embedding and database time are reported separately, since embedding usually
 * dominates.
 */
export function createSearch(embedder: Embedder, stores: VectorStore[]) {
  const byBackend = new Map(stores.map((s) => [s.backend, s]));
  return async function search(req: SearchRequest): Promise<SearchResult> {
    const store = byBackend.get(req.backend);
    if (!store) throw new UnknownBackendError(`Backend "${req.backend}" is not configured`);
    const t0 = performance.now();
    const { vectors } = await embedder.embed([req.query], `search/${req.collection}`);
    const t1 = performance.now();
    const hits = await store.search(req.collection, { vector: vectors[0]!, text: req.query, k: req.k, mode: req.mode, filter: req.filter, distinctDocuments: req.distinctDocuments });
    return { hits, timings: { embedMs: t1 - t0, searchMs: performance.now() - t1 } };
  };
}

export type Search = ReturnType<typeof createSearch>;
