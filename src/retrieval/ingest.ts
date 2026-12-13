import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Embedder } from "../embeddings/embedder.ts";
import { chunkDocument, type ChunkingOptions } from "./chunker.ts";
import { parseMarkdown } from "./markdown.ts";
import type { Backend, VectorStore } from "./store.ts";
import type { Chunk, SourceDocument } from "./types.ts";

/**
 * One ingestion run. `rebuild` drops and recreates the collection instead of updating it; `prune`
 * deletes stored documents missing from the batch, which is right for a folder sync and wrong for
 * a single upload.
 */
export interface IngestOptions {
  collection: string;
  chunking: ChunkingOptions;
  embedder: Embedder;
  stores: VectorStore[];
  rebuild?: boolean;
  prune?: boolean;
  log?: (message: string) => void;
}

export interface StoreReport {
  written: number;
  skipped: number;
  deleted: number;
  writeMs: number;
  indexMs: number;
  totalChunks: number;
  bytes?: number;
}

export interface IngestReport {
  collection: string;
  chunking: ChunkingOptions;
  embeddingModel: string;
  documents: number;
  chunks: number;
  chunkTokens: { mean: number; max: number };
  embedded: { documents: number; chunks: number; tokens: number; costUSD: number; ms: number };
  stores: Record<string, StoreReport>;
}

export async function readMarkdownFolder(dir: string): Promise<SourceDocument[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries.filter((e) => e.isFile() && e.name.endsWith(".md")).map((e) => join(e.parentPath, e.name)).sort();
  const documents = [];
  for (const file of files) {
    const doc = parseMarkdown(relative(dir, file), await readFile(file, "utf8"));
    if (doc.body) documents.push(doc);
  }
  return documents;
}

/**
 * The core of ingestion, shared by the folder job and single-document uploads: chunk every
 * document, embed what changed, write it to every store, then let each store build its indexes.
 *
 * It is idempotent, so it can be re-run at any time:
 * - a document whose content hash is already stored is skipped: no embedding, no write
 * - a changed document has all of its old chunks replaced in one atomic step, so a shorter new
 *   version leaves no stale chunks behind
 * - with `prune`, stored documents missing from the batch are deleted
 * Each store is compared separately, but each changed chunk is embedded only once, however many
 * stores receive it; embedding is by far the slowest step.
 */
export async function ingestDocuments(documents: SourceDocument[], options: IngestOptions): Promise<IngestReport> {
  const { collection, chunking, embedder, stores, prune = false, log = () => {} } = options;
  const chunksByDoc = new Map<string, Chunk[]>(documents.map((d) => [d.path, chunkDocument(d, chunking)]));
  const allChunks = [...chunksByDoc.values()].flat();
  log(`${documents.length} documents → ${allChunks.length} chunks (max ${chunking.maxTokens} tokens, overlap ${chunking.overlapTokens})`);

  const plans = new Map<Backend, { toWrite: Set<string>; toDelete: string[] }>();
  for (const store of stores) {
    await store.ensureCollection(collection, embedder.dimensions, { rebuild: options.rebuild });
    const stored = await store.documentHashes(collection);
    const toWrite = new Set(documents.filter((d) => stored.get(d.path) !== d.hash).map((d) => d.path));
    const toDelete = prune ? [...stored.keys()].filter((path) => !chunksByDoc.has(path)) : [];
    plans.set(store.backend, { toWrite, toDelete });
  }
  const needed = new Set([...plans.values()].flatMap((p) => [...p.toWrite]));
  const pending = documents.filter((d) => needed.has(d.path));
  const pendingChunks = pending.flatMap((d) => chunksByDoc.get(d.path)!);

  const embedStarted = performance.now();
  const embedded = pendingChunks.length ? await embedder.embed(pendingChunks.map((c) => c.text), `ingest/${collection}`) : { vectors: [], tokens: 0, costUSD: 0 };
  const embedMs = performance.now() - embedStarted;
  const vectorOf = new Map(pendingChunks.map((c, i) => [c.id, embedded.vectors[i]!]));
  if (pendingChunks.length) log(`embedded ${pendingChunks.length} chunks from ${pending.length} changed documents in ${(embedMs / 1000).toFixed(1)}s`);

  const report: IngestReport = {
    collection,
    chunking,
    embeddingModel: embedder.model,
    documents: documents.length,
    chunks: allChunks.length,
    chunkTokens: allChunks.length
      ? { mean: Math.round(allChunks.reduce((n, c) => n + c.tokens, 0) / allChunks.length), max: Math.max(...allChunks.map((c) => c.tokens)) }
      : { mean: 0, max: 0 },
    embedded: { documents: pending.length, chunks: pendingChunks.length, tokens: embedded.tokens, costUSD: embedded.costUSD, ms: Math.round(embedMs) },
    stores: {},
  };

  for (const store of stores) {
    const plan = plans.get(store.backend)!;
    const started = performance.now();
    for (const path of plan.toWrite) {
      const chunks = chunksByDoc.get(path)!;
      await store.replaceDocument(collection, path, chunks, chunks.map((c) => vectorOf.get(c.id)!));
    }
    await store.deleteDocuments(collection, plan.toDelete);
    const writeMs = performance.now() - started;
    const changed = plan.toWrite.size + plan.toDelete.length > 0;
    const { indexMs } = changed ? await store.finalize(collection) : { indexMs: 0 };
    const stats = await store.stats(collection);
    report.stores[store.backend] = {
      written: plan.toWrite.size,
      skipped: documents.length - plan.toWrite.size,
      deleted: plan.toDelete.length,
      writeMs: Math.round(writeMs),
      indexMs: Math.round(indexMs),
      totalChunks: stats.chunks,
      ...(stats.bytes !== undefined && { bytes: stats.bytes }),
    };
    log(`${store.backend}: wrote ${plan.toWrite.size}, skipped ${documents.length - plan.toWrite.size}, deleted ${plan.toDelete.length}; ${stats.chunks} chunks stored`);
  }
  return report;
}

/**
 * The ingestion job behind `npm run ingest`: makes a collection mirror a folder of markdown files,
 * adding new pages, replacing changed ones and deleting those that disappeared.
 */
export async function ingestDirectory(options: IngestOptions & { dir: string }): Promise<IngestReport> {
  return ingestDocuments(await readMarkdownFolder(options.dir), { ...options, prune: true });
}
