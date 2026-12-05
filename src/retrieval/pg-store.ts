import pg from "pg";
import pgvector from "pgvector/pg";
import { candidatesFor, RRF_K, type CollectionStats, type VectorStore } from "./store.ts";
import type { Chunk, SearchHit, SearchQuery } from "./types.ts";

/** HNSW parameters shared with the Qdrant store, so the two backends are compared like for like. */
const HNSW = { m: 16, efConstruction: 100, efSearch: 100 };

/**
 * Keyword search ignores query terms found in more than this share of chunks. Postgres ranking
 * (ts_rank_cd) has no inverse document frequency, so without pruning, words like "node" or "run"
 * (in ~45% of Kubernetes chunks) outweigh the rare terms that identify the right document.
 */
const MAX_DOCUMENT_FREQUENCY = 0.2;
/** Terms found in at most this many chunks are always kept, so small collections are not pruned empty. */

const table = (collection: string) => {
  if (!/^[a-z0-9_]+$/.test(collection)) throw new Error(`Invalid collection name "${collection}"`);
  return `chunks_${collection}`;
};

/**
 * Postgres with pgvector: one table per collection, holding chunk text, metadata, the embedding
 * and a generated full-text vector. Vector search uses an HNSW index on cosine distance; keyword
 * search uses a GIN index on the tsvector; hybrid search fuses both rankings in one SQL query.
 */
export class PgVectorStore implements VectorStore {
  readonly backend = "pgvector" as const;
  readonly #pool: pg.Pool;

  constructor(connectionString: string) {
    this.#pool = new pg.Pool({
      connectionString,
      max: 10,
      // Search settings per connection, so a search is one round trip. relaxed_order lets a
      // filtered HNSW scan continue until enough rows pass the filter (pgvector >= 0.8).
      options: `-c hnsw.ef_search=${HNSW.efSearch} -c hnsw.iterative_scan=relaxed_order`,
    });
    this.#pool.on("connect", (client) => pgvector.registerTypes(client));
  }

  async ensureCollection(collection: string, dimensions: number, { rebuild = false } = {}): Promise<void> {
    const t = table(collection);
    const client = await this.#pool.connect();
    try {
      await client.query("CREATE EXTENSION IF NOT EXISTS vector");
      // Types are registered per connection; the first connection may predate the extension.
      await pgvector.registerTypes(client);
      if (rebuild) await client.query(`DROP TABLE IF EXISTS ${t}, ${t}_terms`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS ${t} (
          id           text PRIMARY KEY,
          doc_path     text NOT NULL,
          doc_hash     text NOT NULL,
          title        text NOT NULL,
          section      text NOT NULL,
          headings     text[] NOT NULL,
          heading_path text NOT NULL,
          chunk_index  int  NOT NULL,
          content      text NOT NULL,
          tokens       int  NOT NULL,
          embedding    vector(${dimensions}) NOT NULL,
          -- Title and headings weigh more than body text in keyword ranking.
          tsv tsvector GENERATED ALWAYS AS (
            setweight(to_tsvector('english', title || ' ' || heading_path), 'A') ||
            setweight(to_tsvector('english', content), 'B')
          ) STORED
        )`);
      await client.query(`CREATE INDEX IF NOT EXISTS ${t}_doc_path ON ${t} (doc_path)`);
      await client.query(`CREATE INDEX IF NOT EXISTS ${t}_section ON ${t} (section)`);
    } finally {
      client.release();
    }
  }

  async documentHashes(collection: string): Promise<Map<string, string>> {
    const { rows } = await this.#pool.query<{ doc_path: string; doc_hash: string }>(`SELECT DISTINCT doc_path, doc_hash FROM ${table(collection)}`);
    return new Map(rows.map((r) => [r.doc_path, r.doc_hash]));
  }

  async replaceDocument(collection: string, docPath: string, chunks: Chunk[], vectors: number[][]): Promise<void> {
    const t = table(collection);
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM ${t} WHERE doc_path = $1`, [docPath]);
      for (const [i, c] of chunks.entries()) {
        await client.query(
          `INSERT INTO ${t} (id, doc_path, doc_hash, title, section, headings, heading_path, chunk_index, content, tokens, embedding)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [c.id, c.docPath, c.docHash, c.title, c.section, c.headings, c.headings.join(" "), c.index, c.text, c.tokens, pgvector.toSql(vectors[i]!)],
        );
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async deleteDocuments(collection: string, docPaths: string[]): Promise<void> {
    if (docPaths.length) await this.#pool.query(`DELETE FROM ${table(collection)} WHERE doc_path = ANY($1)`, [docPaths]);
  }

  async documentChunks(collection: string, docPath: string) {
    const { rows } = await this.#pool.query(`SELECT id, doc_hash, content FROM ${table(collection)} WHERE doc_path = $1 ORDER BY chunk_index`, [docPath]);
    return rows.map((r) => ({ id: r.id as string, docHash: r.doc_hash as string, text: r.content as string }));
  }

  /** Index builds are faster after a bulk load than row by row during it. */
  async finalize(collection: string): Promise<{ indexMs: number }> {
    const t = table(collection);
    const started = performance.now();
    await this.#pool.query(`CREATE INDEX IF NOT EXISTS ${t}_embedding ON ${t} USING hnsw (embedding vector_cosine_ops) WITH (m = ${HNSW.m}, ef_construction = ${HNSW.efConstruction})`);
    await this.#pool.query(`CREATE INDEX IF NOT EXISTS ${t}_tsv ON ${t} USING gin (tsv)`);
    // Per-term document frequencies for keyword-query pruning, refreshed after every load.
    await this.#pool.query(`DROP TABLE IF EXISTS ${t}_terms`);
    await this.#pool.query(`CREATE TABLE ${t}_terms AS SELECT word, ndoc FROM ts_stat('SELECT tsv FROM ${t}')`);
    await this.#pool.query(`ALTER TABLE ${t}_terms ADD PRIMARY KEY (word)`);
    await this.#pool.query(`ANALYZE ${t}`);
    return { indexMs: performance.now() - started };
  }

  async search(collection: string, q: SearchQuery): Promise<SearchHit[]> {
    const t = table(collection);
    const client = await this.#pool.connect();
    try {
      // Exact search disables index scans for this query only, which needs a transaction.
      if (q.exact) await client.query("BEGIN; SET LOCAL enable_indexscan = off");
      const params: unknown[] = [pgvector.toSql(q.vector), q.k];
      const where = q.filter?.section ? `WHERE section = $${params.push(q.filter.section)}` : "";
      const columns = "c.id, c.doc_path, c.title, c.section, c.headings, c.content";

      const sql =
        q.mode === "vector"
          ? `SELECT ${columns}, 1 - (c.embedding <=> $1) AS score
             FROM ${t} c ${where.replace("section", "c.section")}
             ORDER BY c.embedding <=> $1 LIMIT $2`
          : `WITH vector_hits AS (
               SELECT id, row_number() OVER (ORDER BY distance) AS rank
               FROM (SELECT id, embedding <=> $1 AS distance FROM ${t} ${where} ORDER BY distance LIMIT $${params.push(candidatesFor(q.k))}) v
             ),
             -- Any query term may match (OR), ranked by cover density; AND would match almost nothing
             -- for natural questions. Terms too common to discriminate are left out (see above).
             keyword_query AS (
               SELECT to_tsquery('simple', coalesce(string_agg(quote_literal(term.word), ' | '), '')) AS query
               FROM unnest(tsvector_to_array(to_tsvector('english', $${params.push(q.text)}))) AS lexeme(word)
               JOIN ${t}_terms term USING (word)
               WHERE term.ndoc <= greatest(10, ${MAX_DOCUMENT_FREQUENCY} * (SELECT count(*) FROM ${t}))
             ),
             keyword_hits AS (
               SELECT id, row_number() OVER (ORDER BY ts_rank_cd(tsv, query) DESC) AS rank
               FROM ${t}, keyword_query
               WHERE tsv @@ query ${where ? `AND ${where.slice(6)}` : ""}
               ORDER BY ts_rank_cd(tsv, query) DESC LIMIT $${params.length - 1}
             )
             SELECT ${columns},
                    coalesce(1.0 / (${RRF_K} + v.rank), 0) + coalesce(1.0 / (${RRF_K} + k.rank), 0) AS score
             FROM vector_hits v FULL OUTER JOIN keyword_hits k USING (id)
             JOIN ${t} c USING (id)
             -- Equal RRF scores are common; break ties by id so results are deterministic.
             ORDER BY score DESC, c.id LIMIT $2`;

      const { rows } = await client.query(sql, params);
      if (q.exact) await client.query("COMMIT");
      return rows.map((r) => ({ id: r.id, docPath: r.doc_path, title: r.title, section: r.section, headings: r.headings, text: r.content, score: Number(r.score) }));
    } catch (e) {
      if (q.exact) await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async stats(collection: string): Promise<CollectionStats> {
    const t = table(collection);
    const { rows } = await this.#pool.query(`SELECT count(*)::int AS chunks, pg_total_relation_size('${t}')::bigint AS bytes FROM ${t}`);
    return { chunks: rows[0].chunks, bytes: Number(rows[0].bytes) };
  }

  async ping(): Promise<boolean> {
    return (await this.#pool.query("SELECT 1 AS ok")).rows[0]?.ok === 1;
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}
