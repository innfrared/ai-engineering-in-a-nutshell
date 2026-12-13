import pg from "pg";
import pgvector from "pgvector/pg";
import { candidatesFor, collapseByDocument, RRF_K, type CollectionStats, type VectorStore } from "./store.ts";
import type { Chunk, SearchHit, SearchQuery } from "./types.ts";

const HNSW = { m: 16, efConstruction: 100, efSearch: 100 };
const MAX_DOCUMENT_FREQUENCY = 0.2;
const ALWAYS_KEEP_UP_TO = 10;

const table = (collection: string) => {
  if (!/^[a-z0-9_]+$/.test(collection)) throw new Error(`Invalid collection name "${collection}"`);
  return `chunks_${collection}`;
};

/**
 * The Postgres + pgvector backend: one table per collection holding each chunk's text, metadata,
 * embedding and a generated full-text vector in which the title and headings weigh more than the
 * body. Ingestion fills it through replaceDocument (one transaction per document) and finalize
 * builds the indexes after the load, which is faster than maintaining them row by row: HNSW for
 * cosine distance, GIN for full text, B-trees for the document and section filters.
 *
 * Search is a single SQL statement per query. Vector mode orders by cosine distance through the
 * HNSW index. Hybrid mode takes the vector and keyword candidates and fuses them with RRF, breaking
 * ties by id so results are deterministic. The keyword side matches any query term (requiring all
 * of them would match almost nothing for natural questions), but leaves out terms that appear in
 * more than MAX_DOCUMENT_FREQUENCY of the chunks: Postgres ranking has no inverse document
 * frequency, so without pruning, common words outweigh the rare ones that identify a document.
 * Term frequencies are recomputed by finalize; terms found in at most ALWAYS_KEEP_UP_TO chunks are
 * always kept, so small collections are not pruned empty.
 *
 * HNSW parameters match the Qdrant store, so the two are compared like for like. Every pooled
 * connection sets ef_search and iterative scanning up front, so a search is one round trip and a
 * filtered HNSW scan keeps going until it has k matching rows. Vectors are written as text and
 * never read back, so no pgvector type parser is registered on the pool.
 */
export class PgVectorStore implements VectorStore {
  readonly backend = "pgvector" as const;
  readonly #pool: pg.Pool;

  constructor(connectionString: string) {
    this.#pool = new pg.Pool({
      connectionString,
      max: 10,
      options: `-c hnsw.ef_search=${HNSW.efSearch} -c hnsw.iterative_scan=relaxed_order`,
    });
  }

  async ensureCollection(collection: string, dimensions: number, { rebuild = false } = {}): Promise<void> {
    const t = table(collection);
    const client = await this.#pool.connect();
    try {
      await client.query("CREATE EXTENSION IF NOT EXISTS vector");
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

  async finalize(collection: string): Promise<{ indexMs: number }> {
    const t = table(collection);
    const started = performance.now();
    await this.#pool.query(`CREATE INDEX IF NOT EXISTS ${t}_embedding ON ${t} USING hnsw (embedding vector_cosine_ops) WITH (m = ${HNSW.m}, ef_construction = ${HNSW.efConstruction})`);
    await this.#pool.query(`CREATE INDEX IF NOT EXISTS ${t}_tsv ON ${t} USING gin (tsv)`);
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
      if (q.exact) await client.query("BEGIN; SET LOCAL enable_indexscan = off");
      // With distinct documents, fetch enough chunks that k documents remain after collapsing.
      const limit = q.distinctDocuments ? candidatesFor(q.k) : q.k;
      // Parameters are numbered as the query uses them, so each mode sends only what it needs.
      const params: unknown[] = [];
      const param = (value: unknown) => `$${params.push(value)}`;
      const conditions = [
        ...(q.filter?.section ? [`section = ${param(q.filter.section)}`] : []),
        ...(q.filter?.docPaths ? [`doc_path = ANY(${param(q.filter.docPaths)})`] : []),
      ];
      const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
      const and = conditions.length ? `AND ${conditions.join(" AND ")}` : "";
      const columns = "c.id, c.doc_path, c.title, c.section, c.headings, c.content";
      const keywordQuery = () => `keyword_query AS (
               SELECT to_tsquery('simple', coalesce(string_agg(quote_literal(term.word), ' | '), '')) AS query
               FROM unnest(tsvector_to_array(to_tsvector('english', ${param(q.text)}))) AS lexeme(word)
               JOIN ${t}_terms term USING (word)
               WHERE term.ndoc <= greatest(${ALWAYS_KEEP_UP_TO}, ${MAX_DOCUMENT_FREQUENCY} * (SELECT count(*) FROM ${t}))
             )`;

      let sql: string;
      if (q.mode === "vector") {
        const vector = param(pgvector.toSql(q.vector));
        sql = `SELECT ${columns}, 1 - (c.embedding <=> ${vector}) AS score
             FROM ${t} c ${where}
             ORDER BY c.embedding <=> ${vector} LIMIT ${param(limit)}`;
      } else if (q.mode === "keyword") {
        sql = `WITH ${keywordQuery()}
             SELECT ${columns}, ts_rank_cd(c.tsv, query) AS score
             FROM ${t} c, keyword_query
             WHERE c.tsv @@ query ${and}
             ORDER BY score DESC, c.id LIMIT ${param(limit)}`;
      } else {
        const vector = param(pgvector.toSql(q.vector));
        const candidates = param(candidatesFor(q.k));
        sql = `WITH vector_hits AS (
               SELECT id, row_number() OVER (ORDER BY distance) AS rank
               FROM (SELECT id, embedding <=> ${vector} AS distance FROM ${t} ${where} ORDER BY distance LIMIT ${candidates}) v
             ),
             ${keywordQuery()},
             keyword_hits AS (
               SELECT id, row_number() OVER (ORDER BY ts_rank_cd(tsv, query) DESC) AS rank
               FROM ${t}, keyword_query
               WHERE tsv @@ query ${and}
               ORDER BY ts_rank_cd(tsv, query) DESC LIMIT ${candidates}
             )
             SELECT ${columns},
                    coalesce(1.0 / (${RRF_K} + v.rank), 0) + coalesce(1.0 / (${RRF_K} + k.rank), 0) AS score
             FROM vector_hits v FULL OUTER JOIN keyword_hits k USING (id)
             JOIN ${t} c USING (id)
             ORDER BY score DESC, c.id LIMIT ${param(limit)}`;
      }

      const { rows } = await client.query(sql, params);
      if (q.exact) await client.query("COMMIT");
      const hits = rows.map((r) => ({ id: r.id, docPath: r.doc_path, title: r.title, section: r.section, headings: r.headings, text: r.content, score: Number(r.score) }));
      return q.distinctDocuments ? collapseByDocument(hits, q.k) : hits;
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

  async dropCollection(collection: string): Promise<void> {
    const t = table(collection);
    await this.#pool.query(`DROP TABLE IF EXISTS ${t}, ${t}_terms`);
  }

  async ping(): Promise<boolean> {
    return (await this.#pool.query("SELECT 1 AS ok")).rows[0]?.ok === 1;
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}
