/**
 * Starts the API: chat with memory (Redis) that answers from the indexed documents, semantic
 * search (pgvector, Qdrant) and document upload.
 *
 *   docker compose up -d
 *   npm run serve                       # local model by default; PROVIDER=hosted for OpenAI
 */
import { serve } from "@hono/node-server";
import { env } from "../config/env.ts";
import { flushLangfuse } from "../llm/langfuse.ts";
import { createProvider } from "../llm/provider.ts";
import { ChatService } from "../memory/chat-service.ts";
import { RedisMemoryStore } from "../memory/redis-store.ts";
import { createEmbedder } from "../embeddings/embedder.ts";
import { PgVectorStore } from "../retrieval/pg-store.ts";
import { QdrantStore } from "../retrieval/qdrant-store.ts";
import { createSearch } from "../retrieval/search.ts";
import { createDocumentIndex } from "../retrieval/document-index.ts";
import { createKnowledge } from "../rag/knowledge.ts";
import { ragSystemPrompt } from "../rag/prompt.ts";
import { createCrossEncoderReranker } from "../rag/reranker.ts";
import { createRetriever, DEFAULT_RETRIEVAL } from "../rag/retriever.ts";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { chatModel } from "../langchain/models.ts";
import { buildRagChain, buildRetriever } from "../langchain/rag-chain.ts";
import { readTools, writeTools } from "../langchain/tools.ts";
import { buildWorkflow, workflowModels } from "../langchain/workflow.ts";
import { createAnswerCheck, DOCUMENT_RULES, LIVE_DATA_RULES } from "../security/answer-verifier.ts";
import { createApp } from "./app.ts";
import { logJson } from "./logger.ts";

const store = await RedisMemoryStore.connect(env.REDIS_URL, env.SESSION_TTL_SECONDS);
const provider = createProvider(env.PROVIDER);
const embedder = createEmbedder();
const pgvector = new PgVectorStore(env.DATABASE_URL);
const qdrant = new QdrantStore(env.QDRANT_URL);

const reranker = createCrossEncoderReranker();
const retrieve = createRetriever({
  embedder,
  store: env.RAG_BACKEND === "qdrant" ? qdrant : pgvector,
  collection: env.SEARCH_COLLECTION,
  reranker,
});
// Answers from documents may only link to the documentation site.
const corpusLinksOnly = { secrets: [], allowedHosts: [new URL(env.CORPUS_BASE_URL).hostname] };
const chat = new ChatService({
  store,
  provider,
  limits: { windowTurns: env.MEMORY_WINDOW_TURNS, tokenLimit: env.CONTEXT_TOKEN_LIMIT, summaryTokenLimit: env.SUMMARY_TOKEN_LIMIT },
  knowledge: createKnowledge(retrieve, { baseUrl: env.CORPUS_BASE_URL, retrieval: { ...DEFAULT_RETRIEVAL, k: env.RAG_K } }),
  check: createAnswerCheck(provider, { rules: DOCUMENT_RULES, tag: "chat.verify" }),
  outputPolicy: corpusLinksOnly,
  systemPrompt: ragSystemPrompt(env.CORPUS_NAME),
  log: (event) => logJson(event.event === "memory.error" ? "error" : "info", event),
});

const search = createSearch(embedder, [pgvector, qdrant]);
const documents = createDocumentIndex({ stores: [pgvector, qdrant], embedder, collection: env.SEARCH_COLLECTION, chunking: { maxTokens: 512, overlapTokens: 64 } });
// LangGraph assistant: paused approvals are checkpointed in Postgres, so they survive restarts.
const checkpointer = PostgresSaver.fromConnString(env.DATABASE_URL);
await checkpointer.setup();
const llm = chatModel(provider);
const assistantTools = { read: readTools(), write: writeTools(documents) };
const assistant = buildWorkflow({
  models: workflowModels(llm, [...assistantTools.read, ...assistantTools.write]),
  rag: buildRagChain(buildRetriever({ embedder, store: pgvector, collection: env.SEARCH_COLLECTION, reranker, llm }, { k: env.RAG_K, rerank: true, multiQuery: false, candidates: 20 }), llm, { baseUrl: env.CORPUS_BASE_URL, topic: env.CORPUS_NAME, topK: env.RAG_K }),
  readTools: assistantTools.read,
  writeTools: assistantTools.write,
  checkpointer,
  topic: env.CORPUS_NAME,
  check: {
    docs: createAnswerCheck(provider, { rules: DOCUMENT_RULES, tag: "assistant.verify" }),
    tools: createAnswerCheck(provider, { rules: LIVE_DATA_RULES, tag: "assistant.verify" }),
  },
  outputPolicy: corpusLinksOnly,
});

const ping = async () => (await Promise.all([store.ping(), pgvector.ping(), qdrant.ping()])).every(Boolean);

const app = createApp({ chat, store, search, documents, assistant, defaultCollection: env.SEARCH_COLLECTION, ping });
const server = serve({ fetch: app.fetch, port: env.PORT, hostname: "127.0.0.1" }, (info) =>
  logJson("info", { event: "server.started", url: `http://127.0.0.1:${info.port}` }),
);

// Finish in-flight requests, then release connections.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close(async () => {
      await Promise.all([store.close(), pgvector.close(), qdrant.close(), checkpointer.end(), flushLangfuse()]);
      process.exit(0);
    });
  });
}
