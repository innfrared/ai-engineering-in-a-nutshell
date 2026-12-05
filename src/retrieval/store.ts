import type { Chunk, SearchHit, SearchQuery } from "./types.ts";

export const BACKENDS = ["pgvector", "qdrant"] as const;
export type Backend = (typeof BACKENDS)[number];

export interface CollectionStats {
  chunks: number;
  /** On-disk size of data plus indexes, where the backend reports it. */
  bytes?: number;
}

/** A searchable collection of embedded chunks. Implemented by Postgres + pgvector and by Qdrant. */
export interface VectorStore {
  readonly backend: Backend;
  /** Creates the collection if missing; `rebuild` drops it first. */
  ensureCollection(collection: string, dimensions: number, options?: { rebuild?: boolean }): Promise<void>;
  /** docPath → docHash of what is stored, so unchanged documents can be skipped. */
  documentHashes(collection: string): Promise<Map<string, string>>;
  /** Replaces all chunks of one document atomically. */
  replaceDocument(collection: string, docPath: string, chunks: Chunk[], vectors: number[][]): Promise<void>;
  deleteDocuments(collection: string, docPaths: string[]): Promise<void>;
  /** The stored chunks of one document, in order. */
  documentChunks(collection: string, docPath: string): Promise<{ id: string; docHash: string; text: string }[]>;
  /** Builds or refreshes search indexes after a load; returns how long it took. */
  finalize(collection: string): Promise<{ indexMs: number }>;
  search(collection: string, query: SearchQuery): Promise<SearchHit[]>;
  stats(collection: string): Promise<CollectionStats>;
  close(): Promise<void>;
}

/** Reciprocal-rank-fusion constant used by both backends' hybrid search. */
export const RRF_K = 60;

/** Each retriever contributes this many candidates per requested result before fusion. */
export const candidatesFor = (k: number) => Math.max(40, k * 8);
