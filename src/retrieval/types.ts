export interface SourceDocument {
  /** Path relative to the corpus root, e.g. "workloads/pods/disruptions.md". */
  path: string;
  title: string;
  /** Top-level directory, used as a filterable category, e.g. "workloads". */
  section: string;
  /** Cleaned markdown body. */
  body: string;
  /** Hash of the cleaned body; unchanged documents are skipped on re-ingestion. */
  hash: string;
}

export interface Chunk {
  /** Stable id: "<path>#<index>". */
  id: string;
  docPath: string;
  docHash: string;
  title: string;
  section: string;
  /** Heading path of the chunk's first block, e.g. ["Voluntary and involuntary disruptions"]. */
  headings: string[];
  index: number;
  /** The text that is embedded and indexed: a "Title › Heading" line followed by the content. */
  text: string;
  tokens: number;
}

export const SEARCH_MODES = ["vector", "hybrid"] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];

export interface SearchFilter {
  /** Restrict results to one top-level section, e.g. "storage". */
  section?: string;
}

export interface SearchQuery {
  vector: number[];
  text: string;
  k: number;
  mode: SearchMode;
  filter?: SearchFilter;
  /** Bypass the ANN index and scan every vector; used to measure the index's recall. */
  exact?: boolean;
}

export interface SearchHit {
  id: string;
  docPath: string;
  title: string;
  section: string;
  headings: string[];
  text: string;
  /** Cosine similarity in vector mode; fused RRF score in hybrid mode. Comparable only within one result list. */
  score: number;
}
