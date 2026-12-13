import type { Chunk, SearchHit, SearchQuery } from "./types.ts";

export const BACKENDS = ["pgvector", "qdrant"] as const;
export type Backend = (typeof BACKENDS)[number];

export interface CollectionStats {
  chunks: number;
  bytes?: number;
}

/**
 * The contract between the pipeline and a database, implemented by Postgres + pgvector and by
 * Qdrant, so ingestion, search and the evals never depend on which one is behind it.
 *
 * Ingestion drives the write side in order: `ensureCollection` creates the collection (or drops
 * it first with `rebuild`), `documentHashes` tells which stored documents are unchanged,
 * `replaceDocument` swaps all chunks of a changed document in one atomic step, `deleteDocuments`
 * removes documents that left the corpus, and `finalize` builds or refreshes the indexes once the
 * load is done. `search` serves queries; `documentChunks` and `stats` are for inspection and
 * reporting (`bytes` is on-disk size where the backend reports it). `dropCollection` removes a
 * collection and everything in it; it is a no-op when the collection does not exist.
 */
export interface VectorStore {
  readonly backend: Backend;
  ensureCollection(collection: string, dimensions: number, options?: { rebuild?: boolean }): Promise<void>;
  documentHashes(collection: string): Promise<Map<string, string>>;
  replaceDocument(collection: string, docPath: string, chunks: Chunk[], vectors: number[][]): Promise<void>;
  deleteDocuments(collection: string, docPaths: string[]): Promise<void>;
  documentChunks(collection: string, docPath: string): Promise<{ id: string; docHash: string; text: string }[]>;
  finalize(collection: string): Promise<{ indexMs: number }>;
  search(collection: string, query: SearchQuery): Promise<SearchHit[]>;
  stats(collection: string): Promise<CollectionStats>;
  dropCollection(collection: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * Hybrid search settings shared by both backends, so their results stay comparable. Vector and
 * keyword search each return `candidatesFor(k)` candidates, and reciprocal rank fusion scores each
 * candidate as the sum of 1 / (RRF_K + rank) over the lists it appears in: only positions count,
 * so the two kinds of score never need to be put on one scale.
 */
export const RRF_K = 60;

export const candidatesFor = (k: number) => Math.max(40, k * 8);

/**
 * Keeps the best-ranked chunk of each document, up to k. Stores fetch `candidatesFor(k)` chunks
 * when a query asks for distinct documents, so there are enough left after collapsing.
 */
export function collapseByDocument(hits: SearchHit[], k: number): SearchHit[] {
  const seen = new Set<string>();
  return hits.filter((h) => !seen.has(h.docPath) && (seen.add(h.docPath), true)).slice(0, k);
}
