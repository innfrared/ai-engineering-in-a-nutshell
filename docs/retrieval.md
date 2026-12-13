# Semantic search

A folder of Markdown files is chunked, embedded and stored in **PostgreSQL + pgvector** and in
**Qdrant**. `POST /search` queries either one, with cosine-only or hybrid (vector + keyword)
ranking. Measured results are in [results.md](results.md#semantic-search).

## Running it

```sh
docker compose up -d                 # Postgres 18 + pgvector 0.8.7 on :5433, Qdrant 1.20 on :6335
./scripts/fetch-react-docs.sh        # React "Learn" and "Reference" docs (CC BY 4.0), pinned commit
npm run ingest -- --collection react_512 --chunk-tokens 512 --overlap 64
npm run serve

curl -s localhost:8787/search -H 'content-type: application/json' -d '{
  "query": "read the latest value in an effect without re-running it",
  "k": 5, "mode": "hybrid", "backend": "pgvector", "filter": { "section": "learn" } }'
```

`POST /search` takes these fields:

| Field | Values | Default |
|---|---|---|
| `query` | text | (required) |
| `collection` | collection name | `SEARCH_COLLECTION` |
| `k` | 1–50 | 5 |
| `mode` | `"vector"` or `"hybrid"` | `"hybrid"` |
| `backend` | `"pgvector"` or `"qdrant"` | `"pgvector"` |
| `filter.section` | a top-level section | none |

It returns the hits plus separate timings for embedding the query and for the database search.

## Ingestion job (`src/retrieval/ingest.ts`)

1. **Parse.** Read the YAML front matter for the title, then strip HTML comments and Hugo
   shortcodes, keeping the text they wrap.
2. **Chunk.** Split into blocks (headings, paragraphs, whole code fences), each tagged with its
   heading path. Pack consecutive blocks up to `maxTokens` and repeat up to `overlapTokens` of
   trailing content from the previous chunk. Every chunk starts with a `Title › Section` line, so
   its context goes into both the embedding and the keyword index.
3. **Plan.** Each store reports the content hash of every document it holds. Only new or changed
   documents are embedded, each once even when written to both stores. Documents removed from the
   folder are deleted. Re-running on an unchanged folder embeds nothing.
4. **Embed** in batches through the same OpenAI-compatible client as chat. The default is local
   bge-m3 (1024 dimensions, free); `text-embedding-3-small` is a configuration change.
5. **Write.** Each document's chunks are replaced atomically: a transaction in Postgres, delete
   then upsert in Qdrant.
6. **Index.** After the bulk load, build the HNSW index (m = 16, ef_construction = 100 in both),
   the GIN full-text index, and the term statistics used for keyword pruning.

**Metadata per chunk:** id (`path#index`), document path and hash, title, top-level section,
heading path, position, token count.

## Hybrid search

Both backends fuse a vector ranking with a keyword ranking using **Reciprocal Rank Fusion**. Each
retriever contributes up to 40 candidates; RRF needs only ranks, so the two score scales never
have to be compared. How the keyword side works differs:

| | pgvector | Qdrant |
|---|---|---|
| Keyword index | Generated `tsvector` (title and headings weighted A, body B) with a GIN index | Sparse `bm25` vector computed server-side (`qdrant/bm25`), IDF modifier |
| Ranking | `ts_rank_cd` (cover density) | BM25 |
| Query | Query terms ORed, dropping terms found in over 20% of chunks | The query text, sent as is |
| Fusion | One SQL query: two CTEs and a `FULL OUTER JOIN` | Two `prefetch`es with `query: { fusion: "rrf" }` |

**Why prune frequent terms in Postgres:** `ts_rank_cd` has no inverse document frequency.
- In this corpus "node" appears in 47% of chunks and "run" in 44%. Without pruning they outweighed
  "drain" (1.6%) and "maintenance" (1.9%), and hybrid search scored **worse** than vector alone.
- A per-collection term table built with `ts_stat` lets the query drop terms that appear in more
  than 20% of chunks. That is the classic max-document-frequency rule.
- Terms appearing in 10 or fewer chunks are always kept, so small collections are never pruned
  empty.

**Ties:** RRF produces equal scores often (rank 3 in one list ties with rank 3 in the other).
- Postgres breaks ties by id, so its results are deterministic.
- Qdrant breaks them in no fixed order across its parallel segment searches. Three to five of the
  10 queries changed their top 5 between identical runs, so the eval repeats each configuration
  5 times and reports the range.

## pgvector or Qdrant

| | PostgreSQL + pgvector | Qdrant |
|---|---|---|
| **Setup** | One image (`pgvector/pgvector`, 702 MB), `CREATE EXTENSION vector`, a table and SQL indexes. Schema is DDL; full-text search is built in. | One image (`qdrant/qdrant`, 295 MB), a collection with named dense and sparse vectors, and payload indexes. No schema for payloads. BM25 needs no extra component. |
| **Query API** | SQL. Vector, keyword, filters, joins and RRF compose in one statement. Results can join any other table. | REST/gRPC JSON. The universal `query` endpoint with `prefetch` and `fusion` expresses hybrid search directly. Less flexible than SQL, but nothing to hand-write. |
| **Filtering** | `WHERE section = $3` with a B-tree index. HNSW plus a selective filter needs `hnsw.iterative_scan` (pgvector ≥ 0.8), otherwise the index returns fewer than k rows. | Payload indexes (`keyword`, `integer`, `text`…) are used *inside* the graph traversal, so filtered search keeps recall without tuning. |
| **Index behaviour** | The cost-based planner chooses: here it used HNSW for the 2,531-row collection and an exact scan for 1,225 and 624 rows. That is correct at this size, but the plan has to be checked with `EXPLAIN`. | Always uses the graph once a segment is indexed. Small segments are brute-forced unless `indexing_threshold` is lowered, which this setup does. Indexing runs in the background, so a write is visible before it is indexed. |
| **Performance here** | Vector p50 1.2–3.4 ms, hybrid 2.2–5.5 ms. Up to 4,000 queries/s at concurrency 8. | Vector p50 1.1–1.3 ms, hybrid 1.4–1.6 ms. About 2,000–2,900 queries/s, flat across collection sizes, so mostly REST/JSON overhead. |
| **Storage here** | 13–39 MB per collection (table, HNSW, GIN, B-trees). 119 MB container RAM. | 14–34 MB on disk (blocks actually used; apparent size is ~30× larger because of preallocated mmap files). 484 MB container RAM. |
| **Operations** | Backups, replication, access control and monitoring are the ones you already run for Postgres. One system for data and vectors, transactional consistency between them. | A separate system to run, secure, back up and monitor. Built for vector workloads: quantization, sharding, multi-vector and sparse vectors as first-class features. |
| **Cost** | Self-hosted: free. Managed: included in ordinary Postgres plans (Supabase Free: 500 MB, Pro from $25/month; Neon Free: 1 GB per project). | Self-hosted: free (Apache 2.0). Qdrant Cloud: free 1 GB RAM / 4 GB disk cluster; paid clusters billed per vCPU, RAM and disk, about $150–200/month for typical early production. |

**Recommendation:** at this scale both are fast enough that latency doesn't decide it.
- **Postgres + pgvector** if the data already lives in Postgres or needs transactions or joins with
  it, and the corpus fits comfortably on one node. Keep the plan in view and prune keyword queries.
- **Qdrant** for hybrid BM25 search that works without tuning, heavily filtered search, or growth
  to tens of millions of vectors with quantization and sharding.

Prices as of December 2026: [Qdrant pricing](https://qdrant.tech/pricing/),
[Supabase vs Neon free plans](https://neon.com/guides/neon-vs-supabase-free-plan).

## Limits of this setup

- **Small corpus.** 188 documents and 624–2,531 vectors. Latency differences mostly reflect
  per-request overhead (REST vs. the Postgres wire protocol), not ANN algorithms. HNSW recall@10
  was 1.0 for both backends.
- **Approximate chunk sizes.** Token counts use the o200k tokenizer; bge-m3 tokenizes differently,
  so sizes are approximate for the embedding model.
- **No deduplication.** Top-5 lists often contain several chunks of the same document. Grouping by
  document (Qdrant's `/points/query/groups`, or `DISTINCT ON` in SQL) would free slots for other
  documents.
