/**
 * Ingests the corpus once per chunking configuration into both backends, from scratch, and
 * records the ingestion reports (chunks, embedding time, write and index times, storage).
 *
 *   ./scripts/fetch-react-docs.sh && npm run eval:prepare
 *   npm run eval:prepare -- --report      # re-print the last saved ingestion reports
 */
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { env } from "../../src/config/env.ts";
import { createEmbedder } from "../../src/embeddings/embedder.ts";
import { ingestDirectory } from "../../src/retrieval/ingest.ts";
import { PgVectorStore } from "../../src/retrieval/pg-store.ts";
import { QdrantStore } from "../../src/retrieval/qdrant-store.ts";
import type { IngestReport } from "../../src/retrieval/ingest.ts";
import { EVAL_CORPUS, resultPath, saveResult } from "../shared.ts";
import { createStatus, formatMs, loadSaved, paint, printHeader, progressPrefix } from "../terminal.ts";
import { CHUNKINGS } from "./chunkings.ts";
import { BACKEND_STYLE, chunkLabel, printIngestReport } from "./report.ts";

const { values: args } = parseArgs({ options: { report: { type: "boolean", default: false }, file: { type: "string" } } });
if (args.report) {
  const file = args.file ?? resultPath("retrieval/ingest.json");
  const saved = loadSaved<{ embeddingModel: string; reports: IngestReport[] }>(file);
  printHeader("Ingestion", `${saved.reports.length} chunk sizes, from scratch`, [["corpus", "dim", EVAL_CORPUS.dir]]);
  printIngestReport(saved.reports, file);
  process.exit(0);
}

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
printHeader("Ingestion", `${CHUNKINGS.length} chunk sizes into ${stores.length} backends, from scratch`, [
  ["corpus", "dim", EVAL_CORPUS.dir],
  ["chunkings", "dim", CHUNKINGS.map((c) => `${c.collection} ${chunkLabel(c.collection)}`).join(" · ")],
  ["backends", "dim", stores.map((s) => paint(BACKEND_STYLE[s.backend] ?? "reset", s.backend)).join(" · ")],
  ["embedder", "dim", embedder.model],
]);
const status = createStatus();
const reports = [];
for (const [i, c] of CHUNKINGS.entries()) {
  const prefix = progressPrefix(i + 1, CHUNKINGS.length, c.collection, 11);
  status.set(`${prefix}reading and chunking…`);
  const report = await ingestDirectory({
    dir: EVAL_CORPUS.dir,
    collection: c.collection,
    chunking: { maxTokens: c.maxTokens, overlapTokens: c.overlapTokens },
    embedder,
    stores,
    rebuild: true,
    log: (m) => status.set(`${prefix}${m}`),
  });
  status.set(`${prefix}measuring Qdrant storage…`);
  const bytes = qdrantBytes(c.collection);
  if (bytes !== undefined && report.stores.qdrant) report.stores.qdrant.bytes = bytes;
  reports.push(report);
  status.log(`${prefix}${report.chunks.toLocaleString("en-US")} chunks · embedded in ${formatMs(report.embedded.ms)}`);
}
status.stop();
await Promise.all(stores.map((s) => s.close()));
printIngestReport(reports, saveResult("retrieval/ingest.json", { embeddingModel: embedder.model, reports }));
