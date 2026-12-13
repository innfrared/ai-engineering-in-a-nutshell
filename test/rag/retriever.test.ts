import { describe, expect, it } from "vitest";
import type { Turn } from "../../src/memory/types.ts";
import type { Reranker } from "../../src/rag/reranker.ts";
import { contextQuery, createRetriever, fuseRankings, type RetrievalOptions } from "../../src/rag/retriever.ts";
import type { VectorStore } from "../../src/retrieval/store.ts";
import type { SearchHit, SearchQuery } from "../../src/retrieval/types.ts";
import { fakeEmbedder } from "../support/fake-embedder.ts";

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

/** A reranker that scores by a table of query → chunk id → score, recording each query it saw. */
function scriptedReranker(table: Record<string, Record<string, number>>) {
  const seen: string[] = [];
  const reranker: Reranker = { score: async (query, hits) => (seen.push(query), hits.map((h) => table[query]?.[h.id] ?? 0)) };
  return { reranker, seen };
}

const options: RetrievalOptions = { k: 2, mode: "hybrid", rerank: true, context: true, candidates: 10 };
const storageTurn: Turn[] = [
  { role: "user", content: "What is a StorageClass?", at: "" },
  { role: "assistant", content: "…", at: "", sources: [{ id: "sc", docPath: "storage-classes.md", title: "Storage Classes", section: "storage", headings: ["Default StorageClass"], text: "…" }] },
];

describe("fuseRankings", () => {
  it("ranks chunks found by several lists above chunks found by one", () => {
    const fused = fuseRankings([[hit("a"), hit("b")], [hit("c"), hit("b")]]);
    expect(fused.map((h) => h.id)).toEqual(["b", "a", "c"]);
  });
});

describe("contextQuery", () => {
  it("puts the question first, then previous questions and the last answer's topics", () => {
    expect(contextQuery("Can I make one the default?", storageTurn)).toBe("Can I make one the default?\nWhat is a StorageClass?\nStorage Classes › Default StorageClass");
  });
  it("is null without a conversation", () => expect(contextQuery("What is a pod?", [])).toBeNull());
});

describe("createRetriever", () => {
  it("searches the question alone when there is no conversation", async () => {
    const store = scriptedStore({ "What is a pod?": ["p", "q"] });
    const { reranker, seen } = scriptedReranker({});
    const r = await createRetriever({ embedder: fakeEmbedder(), store, collection: "c", reranker })("What is a pod?", [], options);
    expect(r.queries).toEqual(["What is a pod?"]);
    expect(seen).toEqual(["What is a pod?"]);
    expect(r.hits.map((h) => h.id)).toEqual(["p", "q"]);
  });

  it("finds a follow-up through the context query and the last answer's chunks", async () => {
    const question = "Can I make one the default?";
    const withContext = contextQuery(question, storageTurn)!;
    const store = scriptedStore({ [question]: ["noise"], [withContext]: ["sc-intro"] });
    const { reranker, seen } = scriptedReranker({ [question]: { noise: 1 }, [withContext]: { sc: 9, "sc-intro": 5 } });

    const r = await createRetriever({ embedder: fakeEmbedder(), store, collection: "c", reranker })(question, storageTurn, { ...options, k: 3 });

    expect(store.queries.map((q) => q.text)).toEqual([question, withContext]);
    expect(seen).toEqual([question, withContext]);
    expect(r.hits.map((h) => h.id)).toEqual(["sc", "noise", "sc-intro"]);
  });

  it("keeps the question's best match first after a change of topic", async () => {
    const question = "How should I store database passwords?";
    const withContext = contextQuery(question, storageTurn)!;
    const store = scriptedStore({ [question]: ["secret"], [withContext]: ["sc-intro"] });
    const { reranker } = scriptedReranker({ [question]: { secret: 8, sc: -2, "sc-intro": -3 }, [withContext]: { secret: 4, sc: 1, "sc-intro": 2 } });
    const r = await createRetriever({ embedder: fakeEmbedder(), store, collection: "c", reranker })(question, storageTurn, { ...options, k: 1 });
    expect(r.hits.map((h) => h.id)).toEqual(["secret"]);
  });

  it("ignores the conversation when context is off", async () => {
    const store = scriptedStore({ "Can I make one the default?": ["x"] });
    const { reranker, seen } = scriptedReranker({});
    const r = await createRetriever({ embedder: fakeEmbedder(), store, collection: "c", reranker })("Can I make one the default?", storageTurn, { ...options, context: false });
    expect(seen).toEqual(["Can I make one the default?"]);
    expect(r.hits.map((h) => h.id)).toEqual(["x"]);
  });

  it("asks only for k results when there is nothing to fuse or rerank", async () => {
    const store = scriptedStore({ q: ["a", "b", "c", "d"] });
    const r = await createRetriever({ embedder: fakeEmbedder(), store, collection: "c" })("q", [], { k: 2, mode: "hybrid", rerank: false, context: false, candidates: 20 });
    expect(store.queries[0]!.k).toBe(2);
    expect(r.hits).toHaveLength(2);
  });
});
