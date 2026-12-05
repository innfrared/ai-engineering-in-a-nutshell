/**
 * Ingests the corpus once per chunking configuration into both backends, from scratch, and
 * records the ingestion reports (chunks, embedding time, write and index times, storage).
 *
 *   ./scripts/fetch-k8s-docs.sh && npm run eval:prepare
 */
import { execFileSync } from "node:child_process";
import { env } from "../../src/config/env.ts";
import { createEmbedder } from "../../src/embeddings/embedder.ts";
import { ingestDirectory } from "../../src/retrieval/ingest.ts";
import { PgVectorStore } from "../../src/retrieval/pg-store.ts";
import { QdrantStore } from "../../src/retrieval/qdrant-store.ts";
import { saveResult } from "../shared.ts";
import { CHUNKINGS } from "./chunkings.ts";


/**
 * Qdrant does not report collection size over its API, so measure its directory in the container.
 * Disk blocks actually used (du -k), not apparent size: Qdrant preallocates sparse memory-mapped
 * files whose apparent size is ~30× the data.
 */
function qdrantBytes(collection: string): number | undefined {
  try {
    const out = execFileSync("docker", ["compose", "exec", "-T", "qdrant", "du", "-sk", `/qdrant/storage/collections/${collection}`], { encoding: "utf8" });
    return Number(out.split(/\s+/)[0]) * 1024;
  } catch {
    return undefined;
  }
}

const stores = [new PgVectorStore(env.DATABASE_URL), new QdrantStore(env.QDRANT_URL)];
const embedder = createEmbedder();
const reports = [];
for (const c of CHUNKINGS) {
  const report = await ingestDirectory({
    dir: "data/k8s-docs",
    collection: c.collection,
    chunking: { maxTokens: c.maxTokens, overlapTokens: c.overlapTokens },
    embedder,
    stores,
    rebuild: true,
    log: (m) => console.log(`[${c.collection}] ${m}`),
  });
  const bytes = qdrantBytes(c.collection);
  if (bytes !== undefined && report.stores.qdrant) report.stores.qdrant.bytes = bytes;
  reports.push(report);
}
await Promise.all(stores.map((s) => s.close()));
console.log(`→ ${saveResult("retrieval/ingest.json", { embeddingModel: embedder.model, reports })}`);
