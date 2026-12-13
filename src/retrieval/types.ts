/**
 * A markdown page after cleaning, and the input of chunking. `path` is relative to the corpus
 * root and identifies the document everywhere downstream; `section` is its top-level folder and
 * becomes a search filter; `hash` covers the cleaned body, so re-ingestion can skip pages whose
 * content did not change.
 */
export interface SourceDocument {
  path: string;
  title: string;
  section: string;
  body: string;
  hash: string;
}

/**
 * The unit that is embedded, stored and returned by search. `text` is what gets embedded and
 * keyword-indexed: a "Title › Heading" line followed by the content, so a chunk from the middle
 * of a page still says what it is about. `id` ("<path>#<index>") stays the same as long as the
 * page does, which keeps citations and re-ingestion stable.
 */
export interface Chunk {
  id: string;
  docPath: string;
  docHash: string;
  title: string;
  section: string;
  headings: string[];
  index: number;
  text: string;
  tokens: number;
}

/** vector: cosine similarity · keyword: full-text ranking alone · hybrid: both, fused with RRF. */
export const SEARCH_MODES = ["vector", "keyword", "hybrid"] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];

export interface SearchFilter {
  section?: string;
  /** Only these documents. */
  docPaths?: string[];
}

/**
 * What a store's search receives. The query is embedded once by the search service and passed as
 * `vector`, with the raw `text` alongside for the keyword half of hybrid search. `filter.section`
 * limits results to one top-level section; `exact` bypasses the approximate index and scans every
 * vector, which is how the index's recall is measured. `distinctDocuments` returns at most one
 * chunk per document (its best), so k results cover k documents instead of repeating one page.
 */
export interface SearchQuery {
  vector: number[];
  text: string;
  k: number;
  mode: SearchMode;
  filter?: SearchFilter;
  exact?: boolean;
  distinctDocuments?: boolean;
}

/**
 * One ranked result, returned by POST /search and fed to RAG as a source. `score` is the cosine
 * similarity in vector mode and the fused RRF score in hybrid mode, so scores are comparable only
 * within one result list.
 */
export interface SearchHit {
  id: string;
  docPath: string;
  title: string;
  section: string;
  headings: string[];
  text: string;
  score: number;
}
