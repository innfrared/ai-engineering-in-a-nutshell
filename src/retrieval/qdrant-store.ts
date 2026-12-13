import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { QdrantClient } from "@qdrant/js-client-rest";
import { candidatesFor, collapseByDocument, type CollectionStats, type VectorStore } from "./store.ts";
import type { Chunk, SearchHit, SearchQuery } from "./types.ts";

const HNSW = { m: 16, efConstruct: 100, efSearch: 100 };

export function pointId(chunkId: string): string {
  const h = createHash("sha256").update(chunkId).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

interface Payload {
  chunk_id: string;
  doc_path: string;
  doc_hash: string;
  title: string;
  section: string;
  headings: string[];
  content: string;
}

/**
 * The Qdrant backend, holding the same chunks and vectors as the pgvector store for comparison.
 * Each chunk is a point with two named vectors: "dense", the embedding in an HNSW graph with the
 * same parameters as pgvector, and "bm25", a sparse vector Qdrant computes from the chunk text
 * with inverse document frequency built in, so keyword ranking needs no manual pruning. Point ids
 * must be integers or UUIDs, so pointId derives a stable UUID from the chunk id.
 *
 * Qdrant would scan small segments instead of using the graph, so indexing is forced from the
 * first point to measure the same kind of index as pgvector. Indexing runs in the background:
 * finalize waits until every vector is in the graph before the load counts as done. Section and
 * document filters use payload indexes, which Qdrant applies during graph traversal, so filtered
 * search keeps its recall. Hybrid search is one call: the dense and BM25 searches run as
 * prefetches and are fused with RRF on the server.
 */
export class QdrantStore implements VectorStore {
  readonly backend = "qdrant" as const;
  readonly #client: QdrantClient;

  constructor(url: string) {
    this.#client = new QdrantClient({ url, checkCompatibility: false });
  }

  async ensureCollection(collection: string, dimensions: number, { rebuild = false } = {}): Promise<void> {
    const exists = (await this.#client.collectionExists(collection)).exists;
    if (exists && rebuild) await this.#client.deleteCollection(collection);
    if (exists && !rebuild) return;
    await this.#client.createCollection(collection, {
      vectors: { dense: { size: dimensions, distance: "Cosine", hnsw_config: { m: HNSW.m, ef_construct: HNSW.efConstruct } } },
      sparse_vectors: { bm25: { modifier: "idf" } },
      optimizers_config: { indexing_threshold: 1 },
    });
    await this.#client.createPayloadIndex(collection, { field_name: "section", field_schema: "keyword", wait: true });
    await this.#client.createPayloadIndex(collection, { field_name: "doc_path", field_schema: "keyword", wait: true });
  }

  async documentHashes(collection: string): Promise<Map<string, string>> {
    const hashes = new Map<string, string>();
    let offset: string | number | undefined | null;
    do {
      const page = await this.#client.scroll(collection, { limit: 1000, offset: offset ?? undefined, with_payload: ["doc_path", "doc_hash"], with_vector: false });
      for (const p of page.points) {
        const payload = p.payload as Pick<Payload, "doc_path" | "doc_hash">;
        hashes.set(payload.doc_path, payload.doc_hash);
      }
      offset = page.next_page_offset as string | number | null | undefined;
    } while (offset);
    return hashes;
  }

  async replaceDocument(collection: string, docPath: string, chunks: Chunk[], vectors: number[][]): Promise<void> {
    await this.deleteDocuments(collection, [docPath]);
    await this.#client.upsert(collection, {
      wait: true,
      points: chunks.map((c, i) => ({
        id: pointId(c.id),
        vector: { dense: vectors[i]!, bm25: { text: c.text, model: "qdrant/bm25" } },
        payload: { chunk_id: c.id, doc_path: c.docPath, doc_hash: c.docHash, title: c.title, section: c.section, headings: c.headings, content: c.text } satisfies Payload,
      })),
    });
  }

  async deleteDocuments(collection: string, docPaths: string[]): Promise<void> {
    if (!docPaths.length) return;
    await this.#client.delete(collection, { wait: true, filter: { must: [{ key: "doc_path", match: { any: docPaths } }] } });
  }

  async documentChunks(collection: string, docPath: string) {
    const page = await this.#client.scroll(collection, { filter: { must: [{ key: "doc_path", match: { value: docPath } }] }, limit: 10_000, with_payload: true, with_vector: false });
    return page.points
      .map((p) => p.payload as unknown as Payload)
      .sort((a, b) => Number(a.chunk_id.split("#")[1]) - Number(b.chunk_id.split("#")[1]))
      .map((p) => ({ id: p.chunk_id, docHash: p.doc_hash, text: p.content }));
  }

  async finalize(collection: string): Promise<{ indexMs: number }> {
    const started = performance.now();
    for (;;) {
      const info = await this.#client.getCollection(collection);
      if (info.status === "green" && (info.indexed_vectors_count ?? 0) >= (info.points_count ?? 0)) break;
      await sleep(100);
    }
    return { indexMs: performance.now() - started };
  }

  async search(collection: string, q: SearchQuery): Promise<SearchHit[]> {
    const must = [
      ...(q.filter?.section ? [{ key: "section", match: { value: q.filter.section } }] : []),
      ...(q.filter?.docPaths ? [{ key: "doc_path", match: { any: q.filter.docPaths } }] : []),
    ];
    const filter = must.length ? { must } : undefined;
    const params = { hnsw_ef: HNSW.efSearch, exact: q.exact ?? false };
    // With distinct documents, fetch enough points that k documents remain after collapsing.
    const limit = q.distinctDocuments ? candidatesFor(q.k) : q.k;
    const keyword = { query: { text: q.text, model: "qdrant/bm25" }, using: "bm25" } as const;
    const response =
      q.mode === "vector"
        ? await this.#client.query(collection, { query: q.vector, using: "dense", limit, filter, params, with_payload: true })
        : q.mode === "keyword"
          ? await this.#client.query(collection, { ...keyword, limit, filter, with_payload: true })
          : await this.#client.query(collection, {
              prefetch: [
                { query: q.vector, using: "dense", limit: candidatesFor(q.k), filter, params },
                { ...keyword, limit: candidatesFor(q.k), filter },
              ],
              query: { fusion: "rrf" },
              limit,
              with_payload: true,
            });
    const hits = response.points.map((p) => {
      const payload = p.payload as unknown as Payload;
      return { id: payload.chunk_id, docPath: payload.doc_path, title: payload.title, section: payload.section, headings: payload.headings, text: payload.content, score: p.score };
    });
    return q.distinctDocuments ? collapseByDocument(hits, q.k) : hits;
  }

  async stats(collection: string): Promise<CollectionStats> {
    const info = await this.#client.getCollection(collection);
    return { chunks: info.points_count ?? 0 };
  }

  async dropCollection(collection: string): Promise<void> {
    if ((await this.#client.collectionExists(collection)).exists) await this.#client.deleteCollection(collection);
  }

  async ping(): Promise<boolean> {
    return Boolean((await this.#client.versionInfo()).version);
  }

  async close(): Promise<void> {}
}
