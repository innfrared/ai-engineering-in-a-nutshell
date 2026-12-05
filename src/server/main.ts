/**
 * Starts the API: chat with memory (Redis) and semantic search (pgvector, Qdrant).
 *
 *   docker compose up -d
 *   npm run serve                       # hosted chat model; PROVIDER=local for Ollama
 */
import { serve } from "@hono/node-server";
import { env } from "../config/env.ts";
import { createProvider } from "../llm/provider.ts";
import { ChatService } from "../memory/chat-service.ts";
import { RedisMemoryStore } from "../memory/redis-store.ts";
import { createEmbedder } from "../embeddings/embedder.ts";
import { PgVectorStore } from "../retrieval/pg-store.ts";
import { QdrantStore } from "../retrieval/qdrant-store.ts";
import { createSearch } from "../retrieval/search.ts";
import { createApp } from "./app.ts";
import { logJson } from "./logger.ts";

const store = await RedisMemoryStore.connect(env.REDIS_URL, env.SESSION_TTL_SECONDS);
const chat = new ChatService({
  store,
  provider: createProvider(process.env.PROVIDER ?? "hosted"),
  limits: { windowTurns: env.MEMORY_WINDOW_TURNS, tokenLimit: env.CONTEXT_TOKEN_LIMIT, summaryTokenLimit: env.SUMMARY_TOKEN_LIMIT },
  log: (event) => logJson(event.event === "memory.error" ? "error" : "info", event),
});

const pgvector = new PgVectorStore(env.DATABASE_URL);
const qdrant = new QdrantStore(env.QDRANT_URL);
const search = createSearch(createEmbedder(), [pgvector, qdrant]);
const ping = async () => (await Promise.all([store.ping(), pgvector.ping(), qdrant.ping()])).every(Boolean);

const app = createApp({ chat, store, search, defaultCollection: env.SEARCH_COLLECTION, ping });
const server = serve({ fetch: app.fetch, port: env.PORT, hostname: "127.0.0.1" }, (info) =>
  logJson("info", { event: "server.started", url: `http://127.0.0.1:${info.port}` }),
);

// Finish in-flight requests, then release connections.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close(async () => {
      await Promise.all([store.close(), pgvector.close(), qdrant.close()]);
      process.exit(0);
    });
  });
}
