/**
 * Starts the chat API.
 *
 *   docker compose up -d
 *   npm run serve                       # hosted model; PROVIDER=local for Ollama
 */
import { serve } from "@hono/node-server";
import { env } from "../config/env.ts";
import { createProvider } from "../llm/provider.ts";
import { ChatService } from "../memory/chat-service.ts";
import { RedisMemoryStore } from "../memory/redis-store.ts";
import { createApp } from "./app.ts";
import { logJson } from "./logger.ts";

const store = await RedisMemoryStore.connect(env.REDIS_URL, env.SESSION_TTL_SECONDS);
const chat = new ChatService({
  store,
  provider: createProvider(process.env.PROVIDER ?? "hosted"),
  limits: { windowTurns: env.MEMORY_WINDOW_TURNS, tokenLimit: env.CONTEXT_TOKEN_LIMIT, summaryTokenLimit: env.SUMMARY_TOKEN_LIMIT },
  log: (event) => logJson(event.event === "memory.error" ? "error" : "info", event),
});

const server = serve({ fetch: createApp({ chat, store, ping: () => store.ping() }).fetch, port: env.PORT, hostname: "127.0.0.1" }, (info) =>
  logJson("info", { event: "server.started", url: `http://127.0.0.1:${info.port}` }),
);

// Finish in-flight requests, then release Redis.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close(async () => {
      await store.close();
      process.exit(0);
    });
  });
}
