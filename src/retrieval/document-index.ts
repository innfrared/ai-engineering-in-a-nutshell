import type { Embedder } from "../embeddings/embedder.ts";
import type { ChunkingOptions } from "./chunker.ts";
import { ingestDocuments, type IngestReport } from "./ingest.ts";
import { parseMarkdown } from "./markdown.ts";
import type { VectorStore } from "./store.ts";

/**
 * Keeps a collection current one document at a time, behind PUT, GET and DELETE /documents and the
 * assistant's add-note tool. Uploads go through the same idempotent path as the folder job, so an
 * unchanged re-upload is a no-op and a changed one replaces every old chunk in every store.
 */
export function createDocumentIndex(deps: { stores: VectorStore[]; embedder: Embedder; collection: string; chunking: ChunkingOptions }) {
  const [primary] = deps.stores;
  if (!primary) throw new Error("createDocumentIndex needs at least one store");
  return {
    upsert(path: string, content: string): Promise<IngestReport> {
      return ingestDocuments([parseMarkdown(path, content)], { collection: deps.collection, chunking: deps.chunking, embedder: deps.embedder, stores: deps.stores });
    },
    async remove(path: string): Promise<void> {
      await Promise.all(deps.stores.map((s) => s.deleteDocuments(deps.collection, [path])));
    },
    chunks(path: string) {
      return primary.documentChunks(deps.collection, path);
    },
  };
}
