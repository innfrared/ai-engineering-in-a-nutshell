/**
 * MCP server over stdio, for Claude Code (.mcp.json in this repo) or Claude Desktop.
 * Needs the docker compose databases and Ollama (embeddings) running.
 *
 *   node --env-file-if-exists=.env src/mcp/main.ts
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { env } from "../config/env.ts";
import { createEmbedder } from "../embeddings/embedder.ts";
import { flushLangfuse } from "../llm/langfuse.ts";
import { createProvider } from "../llm/provider.ts";
import { answerQuestion } from "../rag/answer.ts";
import { createCrossEncoderReranker } from "../rag/reranker.ts";
import { createRetriever, DEFAULT_RETRIEVAL } from "../rag/retriever.ts";
import { PgVectorStore } from "../retrieval/pg-store.ts";
import { createSearch } from "../retrieval/search.ts";
import { createMcpServer } from "./server.ts";

const log = (event: Record<string, unknown>) => console.error(JSON.stringify({ ts: new Date().toISOString(), ...event }));

const provider = createProvider(process.env.PROVIDER ?? "hosted");
const embedder = createEmbedder();
const store = new PgVectorStore(env.DATABASE_URL);
const retrieve = createRetriever({ embedder, store, collection: env.SEARCH_COLLECTION, provider, reranker: createCrossEncoderReranker(), domain: env.CORPUS_NAME });

const server = createMcpServer({
  search: createSearch(embedder, [store]),
  answer: (question) => answerQuestion({ retrieve, provider, baseUrl: env.CORPUS_BASE_URL }, question, { ...DEFAULT_RETRIEVAL, k: env.RAG_K }),
  collection: env.SEARCH_COLLECTION,
  log,
});

await server.connect(new StdioServerTransport());
log({ event: "mcp.started", transport: "stdio", collection: env.SEARCH_COLLECTION });

const shutdown = async () => {
  await server.close();
  await store.close();
  await flushLangfuse();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
