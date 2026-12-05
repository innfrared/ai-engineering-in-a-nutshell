import type { Embedder } from "../embeddings/embedder.ts";
import type { Provider } from "../llm/provider.ts";
import type { Turn } from "../memory/types.ts";
import { RRF_K, type VectorStore } from "../retrieval/store.ts";
import type { SearchHit, SearchMode } from "../retrieval/types.ts";
import { rewriteQuery } from "./query-rewriter.ts";
import type { Reranker } from "./reranker.ts";

export interface RetrievalOptions {
  k: number;
  mode: SearchMode;
  /** Rewrite the question (standalone + documentation terms) and search with every query. */
  rewrite: boolean;
  /** Reorder candidates with the cross-encoder before taking the top k. */
  rerank: boolean;
  /** Candidates per query, and the pool the reranker sees. */
  candidates: number;
}

export const DEFAULT_RETRIEVAL: RetrievalOptions = { k: 5, mode: "hybrid", rewrite: true, rerank: true, candidates: 20 };

export interface Retrieval {
  hits: SearchHit[];
  queries: string[];
  costUSD: number;
  timings: { rewriteMs: number; searchMs: number; rerankMs: number };
}

export interface RetrieverDependencies {
  embedder: Embedder;
  store: VectorStore;
  collection: string;
  /** Model used for query rewriting. */
  provider: Provider;
  reranker?: Reranker;
  /** Names the corpus for the rewriter, e.g. "the Kubernetes documentation". */
  domain: string;
}

/** Fuses several ranked lists into one by reciprocal rank, keeping the first copy of each chunk. */
export function fuseRankings(lists: SearchHit[][]): SearchHit[] {
  const fused = new Map<string, { hit: SearchHit; score: number }>();
  for (const list of lists) {
    list.forEach((hit, rank) => {
      const entry = fused.get(hit.id) ?? { hit, score: 0 };
      entry.score += 1 / (RRF_K + rank + 1);
      fused.set(hit.id, entry);
    });
  }
  return [...fused.values()].sort((a, b) => b.score - a.score || a.hit.id.localeCompare(b.hit.id)).map((e) => ({ ...e.hit, score: e.score }));
}

/**
 * Question → ranked chunks: optional rewriting, one search per query (embedded in one batch),
 * rank fusion across queries, optional cross-encoder reranking, top k.
 */
export function createRetriever(deps: RetrieverDependencies) {
  return async function retrieve(question: string, history: Turn[], options: RetrievalOptions = DEFAULT_RETRIEVAL): Promise<Retrieval> {
    const rewrite = options.rewrite ? await rewriteQuery(deps.provider, question, history, deps.domain) : undefined;
    const queries = rewrite?.queries ?? [question];

    const searchStarted = performance.now();
    const perQuery = options.rerank || queries.length > 1 ? options.candidates : options.k;
    const { vectors, costUSD: embedCost } = await deps.embedder.embed(queries, "rag.retrieve");
    const lists = await Promise.all(
      queries.map((text, i) => deps.store.search(deps.collection, { vector: vectors[i]!, text, k: perQuery, mode: options.mode })),
    );
    const fused = lists.length === 1 ? lists[0]! : fuseRankings(lists);
    const searchMs = performance.now() - searchStarted;

    const rerankStarted = performance.now();
    // The reranker reads every query, so one weak rewrite (e.g. an unresolved "that") cannot derail it.
    const hits = options.rerank && deps.reranker ? await deps.reranker.rerank(queries.join("\n"), fused, options.k) : fused.slice(0, options.k);
    return {
      hits,
      queries,
      costUSD: (rewrite?.costUSD ?? 0) + embedCost,
      timings: { rewriteMs: rewrite?.latencyMs ?? 0, searchMs, rerankMs: options.rerank ? performance.now() - rerankStarted : 0 },
    };
  };
}

export type Retrieve = ReturnType<typeof createRetriever>;
