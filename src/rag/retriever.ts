import type { Embedder } from "../embeddings/embedder.ts";
import type { Turn } from "../memory/types.ts";
import { RRF_K, type VectorStore } from "../retrieval/store.ts";
import type { SearchHit, SearchMode } from "../retrieval/types.ts";
import type { Reranker } from "./reranker.ts";

/**
 * The retrieval knobs, which are also the variants the RAG eval compares: `rerank` adds the
 * cross-encoder after search, `context` makes retrieval follow the conversation (see
 * createRetriever), and `candidates` is how many results each query contributes and therefore how
 * large a pool the reranker chooses from.
 */
export interface RetrievalOptions {
  k: number;
  mode: SearchMode;
  rerank: boolean;
  context: boolean;
  candidates: number;
}

export const DEFAULT_RETRIEVAL: RetrievalOptions = { k: 5, mode: "hybrid", rerank: true, context: true, candidates: 20 };

export interface Retrieval {
  hits: SearchHit[];
  queries: string[];
  costUSD: number;
  timings: { searchMs: number; rerankMs: number };
}

export interface RetrieverDependencies {
  embedder: Embedder;
  store: VectorStore;
  collection: string;
  reranker?: Reranker;
}

const CONTEXT_USER_TURNS = 2;
const CONTEXT_MAX_CHARS = 1_000;
/** Slightly below the question's weight, so where both rankings tie, the question as asked wins. */
const CONTEXT_RANKING_WEIGHT = 0.9;

/**
 * Merges ranked lists into one ranking. Each chunk scores the sum of weight / (RRF_K + rank) over
 * the lists it appears in, so a chunk found by several lists rises, and only positions count, never
 * raw scores. Weights default to 1; ties are broken by id, which keeps results deterministic.
 */
export function fuseRankings(lists: SearchHit[][], weights: number[] = []): SearchHit[] {
  const fused = new Map<string, { hit: SearchHit; score: number }>();
  lists.forEach((list, l) => {
    list.forEach((hit, rank) => {
      const entry = fused.get(hit.id) ?? { hit, score: 0 };
      entry.score += (weights[l] ?? 1) / (RRF_K + rank + 1);
      fused.set(hit.id, entry);
    });
  });
  return [...fused.values()].sort((a, b) => b.score - a.score || a.hit.id.localeCompare(b.hit.id)).map((e) => ({ ...e.hit, score: e.score }));
}

/**
 * What a follow-up question means is usually spelled out in the turns before it. The context query
 * is the question followed by the previous user messages and the titles of the chunks the last
 * answer used, so "can I make it the default?" carries "StorageClass" into the search. The question
 * comes first: if the text is cut, context goes before the question does. Null without history.
 */
export function contextQuery(question: string, history: Turn[]): string | null {
  const previousQuestions = history.filter((t) => t.role === "user").slice(-CONTEXT_USER_TURNS).reverse().map((t) => t.content);
  const topics = [...new Set(lastSources(history).map((s) => [s.title, ...s.headings.slice(0, 1)].join(" › ")))];
  if (previousQuestions.length === 0 && topics.length === 0) return null;
  return [question, ...previousQuestions, ...topics].join("\n").slice(0, CONTEXT_MAX_CHARS);
}

/** Chunks the most recent answer was based on, offered again as candidates for a follow-up. */
function lastSources(history: Turn[]): SearchHit[] {
  const last = history.findLast((t) => t.role === "assistant");
  return (last?.sources ?? []).map((s) => ({ ...s, score: 0 }));
}

/**
 * The retrieval pipeline behind every answer given from documents: question in, top-k chunks out,
 * with no model call before the answer.
 *
 * 1. Queries: the question as asked, plus, with `context` and a conversation, the context query.
 *    Both are embedded in one batch and searched in hybrid mode.
 * 2. Carry-over: with `context`, the chunks the last answer used join the candidates, because a
 *    follow-up is most often about the same material.
 * 3. Fuse: all lists are merged with reciprocal rank fusion and cut to `candidates`.
 * 4. Rerank: the cross-encoder ranks the candidates against the question and, when there is one,
 *    against the context query, and the two rankings are fused by position. Cross-encoder scores
 *    are not comparable across queries, so neither ranking can override the other: a change of
 *    topic keeps the question's best matches and a follow-up gains its context's. The top k are kept.
 * Cost and per-stage timings are returned so callers and evals can see where the time goes.
 */
export function createRetriever(deps: RetrieverDependencies) {
  return async function retrieve(question: string, history: Turn[], options: RetrievalOptions = DEFAULT_RETRIEVAL): Promise<Retrieval> {
    const withContext = options.context ? contextQuery(question, history) : null;
    const queries = withContext ? [question, withContext] : [question];
    const carried = options.context ? lastSources(history) : [];

    const searchStarted = performance.now();
    const pooled = options.rerank || queries.length > 1 || carried.length > 0;
    const { vectors, costUSD } = await deps.embedder.embed(queries, "rag.retrieve");
    const lists = await Promise.all(
      queries.map((text, i) => deps.store.search(deps.collection, { vector: vectors[i]!, text, k: pooled ? options.candidates : options.k, mode: options.mode })),
    );
    if (carried.length) lists.push(carried);
    const pool = (lists.length === 1 ? lists[0]! : fuseRankings(lists)).slice(0, pooled ? options.candidates : options.k);
    const searchMs = performance.now() - searchStarted;

    const rerankStarted = performance.now();
    let hits = pool.slice(0, options.k);
    if (options.rerank && deps.reranker && pool.length) {
      const rankings = await Promise.all(
        queries.map(async (q) => {
          const scores = await deps.reranker!.score(q, pool);
          return pool.map((h, i) => ({ ...h, score: scores[i]! })).sort((a, b) => b.score - a.score);
        }),
      );
      hits = (rankings.length === 1 ? rankings[0]! : fuseRankings(rankings, [1, CONTEXT_RANKING_WEIGHT])).slice(0, options.k);
    }
    return { hits, queries, costUSD, timings: { searchMs, rerankMs: options.rerank ? performance.now() - rerankStarted : 0 } };
  };
}

export type Retrieve = ReturnType<typeof createRetriever>;
