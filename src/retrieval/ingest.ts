import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Embedder } from "../embeddings/embedder.ts";
import { chunkDocument, type ChunkingOptions } from "./chunker.ts";
import { parseMarkdown } from "./markdown.ts";
import type { Backend, VectorStore } from "./store.ts";
import type { Chunk } from "./types.ts";

export interface IngestOptions {
  dir: string;
  collection: string;
  chunking: ChunkingOptions;
  embedder: Embedder;
  stores: VectorStore[];
  /** Drop and recreate the collection instead of updating it. */
  rebuild?: boolean;
  log?: (message: string) => void;
}

export interface IngestReport {
  collection: string;
  chunking: ChunkingOptions;
  embeddingModel: string;
  documents: number;
  chunks: number;
  chunkTokens: { mean: number; max: number };
  embedded: { documents: number; chunks: number; tokens: number; costUSD: number; ms: number };
  stores: Record<string, { written: number; skipped: number; deleted: number; writeMs: number; indexMs: number; totalChunks: number; bytes?: number }>;
}

async function markdownFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => join(e.parentPath, e.name))
    .sort();
}

/**
 * Ingestion job: parse and chunk every markdown file, embed what changed, write it to each store,
 * then build indexes. Re-running is cheap: documents whose content hash is unchanged in a store
 * are skipped there, and documents that disappeared from the folder are deleted.
 */
export async function ingestDirectory(options: IngestOptions): Promise<IngestReport> {
  const { dir, collection, chunking, embedder, stores, log = () => {} } = options;

  const documents = [];
  for (const file of await markdownFiles(dir)) {
    const doc = parseMarkdown(relative(dir, file), await readFile(file, "utf8"));
    if (doc.body) documents.push(doc);
  }
  const chunksByDoc = new Map<string, Chunk[]>(documents.map((d) => [d.path, chunkDocument(d, chunking)]));
  const allChunks = [...chunksByDoc.values()].flat();
  log(`${documents.length} documents → ${allChunks.length} chunks (max ${chunking.maxTokens} tokens, overlap ${chunking.overlapTokens})`);

  // Work out per store which documents need writing, so each is embedded at most once.
  const plans = new Map<Backend, { toWrite: Set<string>; toDelete: string[] }>();
  for (const store of stores) {
    await store.ensureCollection(collection, embedder.dimensions, { rebuild: options.rebuild });
    const stored = await store.documentHashes(collection);
    const toWrite = new Set(documents.filter((d) => stored.get(d.path) !== d.hash).map((d) => d.path));
    const toDelete = [...stored.keys()].filter((path) => !chunksByDoc.has(path));
    plans.set(store.backend, { toWrite, toDelete });
  }
  const needed = new Set([...plans.values()].flatMap((p) => [...p.toWrite]));
  const pending = documents.filter((d) => needed.has(d.path));
  const pendingChunks = pending.flatMap((d) => chunksByDoc.get(d.path)!);

  const embedStarted = performance.now();
  const embedded = await embedder.embed(pendingChunks.map((c) => c.text), `ingest/${collection}`);
  const embedMs = performance.now() - embedStarted;
  const vectorOf = new Map(pendingChunks.map((c, i) => [c.id, embedded.vectors[i]!]));
  log(`embedded ${pendingChunks.length} chunks from ${pending.length} changed documents in ${(embedMs / 1000).toFixed(1)}s`);

  const report: IngestReport = {
    collection,
    chunking,
    embeddingModel: embedder.model,
    documents: documents.length,
    chunks: allChunks.length,
    chunkTokens: { mean: Math.round(allChunks.reduce((n, c) => n + c.tokens, 0) / allChunks.length), max: Math.max(...allChunks.map((c) => c.tokens)) },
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
    const { indexMs } = await store.finalize(collection);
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
    log(`${store.backend}: wrote ${plan.toWrite.size} documents in ${(writeMs / 1000).toFixed(1)}s, indexed in ${(indexMs / 1000).toFixed(1)}s, ${stats.chunks} chunks stored`);
  }
  return report;
}
