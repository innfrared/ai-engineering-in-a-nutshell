/**
 * Ingests a folder of markdown files into pgvector and/or Qdrant.
 *
 *   ./scripts/fetch-react-docs.sh
 *   npm run ingest -- --dir data/react-docs --collection react_512 --chunk-tokens 512 --overlap 64
 */
import { parseArgs } from "node:util";
import { env } from "../config/env.ts";
import { createEmbedder } from "../embeddings/embedder.ts";
import { ingestDirectory } from "../retrieval/ingest.ts";
import { PgVectorStore } from "../retrieval/pg-store.ts";
import { QdrantStore } from "../retrieval/qdrant-store.ts";
import { BACKENDS, type Backend, type VectorStore } from "../retrieval/store.ts";

const { values: args } = parseArgs({
  options: {
    dir: { type: "string", default: "data/react-docs" },
    collection: { type: "string", default: env.SEARCH_COLLECTION },
    "chunk-tokens": { type: "string", default: "512" },
    overlap: { type: "string", default: "64" },
    stores: { type: "string", default: BACKENDS.join(",") },
    rebuild: { type: "boolean", default: false },
  },
});

const backends = args.stores.split(",") as Backend[];
if (!backends.every((b) => BACKENDS.includes(b))) throw new Error(`--stores must be a subset of ${BACKENDS.join(",")}`);
const stores: VectorStore[] = backends.map((b) => (b === "pgvector" ? new PgVectorStore(env.DATABASE_URL) : new QdrantStore(env.QDRANT_URL)));

try {
  const report = await ingestDirectory({
    dir: args.dir,
    collection: args.collection,
    chunking: { maxTokens: Number(args["chunk-tokens"]), overlapTokens: Number(args.overlap) },
    embedder: createEmbedder(),
    stores,
    rebuild: args.rebuild,
    log: (m) => console.log(m),
  });
  console.log(JSON.stringify(report, null, 2));
} finally {
  await Promise.all(stores.map((s) => s.close()));
}
