import { describe, expect, it } from "vitest";
import { createRetriever, fuseRankings } from "../../src/rag/retriever.ts";
import type { Reranker } from "../../src/rag/reranker.ts";
import type { VectorStore } from "../../src/retrieval/store.ts";
import type { SearchHit, SearchQuery } from "../../src/retrieval/types.ts";
import { fakeEmbedder } from "../support/fake-embedder.ts";
import { fakeProvider, say } from "../support/fake-provider.ts";

const hit = (id: string): SearchHit => ({ id, docPath: `${id}.md`, title: id, section: "s", headings: [], text: `text ${id}`, score: 0 });

/** A store whose results depend only on the query text. */
function scriptedStore(results: Record<string, string[]>): VectorStore & { queries: SearchQuery[] } {
  const queries: SearchQuery[] = [];
  return {
    backend: "pgvector",
    queries,
    search: async (_collection: string, q: SearchQuery) => {
      queries.push(q);
      return (results[q.text] ?? []).slice(0, q.k).map(hit);
    },
  } as unknown as VectorStore & { queries: SearchQuery[] };
}

describe("fuseRankings", () => {
  it("ranks chunks found by several queries above chunks found by one", () => {
    const fused = fuseRankings([[hit("a"), hit("b")], [hit("c"), hit("b")]]);
    expect(fused.map((h) => h.id)).toEqual(["b", "a", "c"]);
  });
});

describe("createRetriever", () => {
  const rewriteAnswer = JSON.stringify({ standalone: "How do I change the grace period?", searchQueries: ["terminationGracePeriodSeconds"] });

  it("searches with the rewritten queries, fuses them and reranks with all queries", async () => {
    const store = scriptedStore({ "How do I change the grace period?": ["x", "y"], terminationGracePeriodSeconds: ["y", "z"] });
    const seen: string[] = [];
    const reranker: Reranker = { rerank: async (q, hits, k) => (seen.push(q), [...hits].reverse().slice(0, k)) };
    const retrieve = createRetriever({ embedder: fakeEmbedder(), store, collection: "c", provider: fakeProvider([say(rewriteAnswer)]).provider, reranker, domain: "docs" });

    const r = await retrieve("And how do I change that?", [], { k: 2, mode: "hybrid", rewrite: true, rerank: true, candidates: 10 });

    expect(r.queries).toEqual(["How do I change the grace period?", "terminationGracePeriodSeconds"]);
    expect(store.queries.map((q) => q.k)).toEqual([10, 10]);
    expect(seen).toEqual(["How do I change the grace period?\nterminationGracePeriodSeconds"]);
    expect(r.hits.map((h) => h.id)).toEqual(["z", "x"]);
  });

  it("falls back to the original question when rewriting fails", async () => {
    const store = scriptedStore({ "what is a pod?": ["p"] });
    const retrieve = createRetriever({ embedder: fakeEmbedder(), store, collection: "c", provider: fakeProvider([say("not json")]).provider, domain: "docs" });
    const r = await retrieve("what is a pod?", [], { k: 3, mode: "vector", rewrite: true, rerank: false, candidates: 10 });
    expect(r.queries).toEqual(["what is a pod?"]);
    expect(r.hits.map((h) => h.id)).toEqual(["p"]);
  });

  it("asks only for k results when there is nothing to fuse or rerank", async () => {
    const store = scriptedStore({ q: ["a", "b", "c", "d"] });
    const retrieve = createRetriever({ embedder: fakeEmbedder(), store, collection: "c", provider: fakeProvider([]).provider, domain: "docs" });
    const r = await retrieve("q", [], { k: 2, mode: "hybrid", rewrite: false, rerank: false, candidates: 20 });
    expect(store.queries[0]!.k).toBe(2);
    expect(r.hits).toHaveLength(2);
  });
});
