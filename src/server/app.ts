import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { BudgetExceededError } from "../llm/budget.ts";
import type { ChatService } from "../memory/chat-service.ts";
import { ContextOverflowError } from "../memory/context.ts";
import type { MemoryStore } from "../memory/store.ts";
import { MEMORY_MODES } from "../memory/types.ts";

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "1–64 characters: letters, digits, _ or -");

const ChatRequest = z.object({
  userId: Id,
  /** Omit to start a new session; the response returns its id. */
  sessionId: Id.optional(),
  message: z.string().trim().min(1).max(8000),
  memory: z.enum(MEMORY_MODES).default("summary"),
  /** Use and update long-term facts. Off for incognito-style requests. */
  useFacts: z.boolean().default(true),
});

export interface AppDependencies {
  chat: ChatService;
  store: MemoryStore;
  /** Readiness check for /health, e.g. a Redis ping. */
  ping?: () => Promise<boolean>;
}

const problem = (c: Context, status: 400 | 404 | 413 | 429 | 500, message: string, details?: unknown) =>
  c.json({ error: { message, ...(details !== undefined && { details }) } }, status);

export function createApp({ chat, store, ping }: AppDependencies) {
  const app = new Hono();

  app.post("/chat", async (c) => {
    const body = ChatRequest.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return problem(c, 400, "Invalid request body", z.flattenError(body.error).fieldErrors);
    const { userId, message, memory, useFacts } = body.data;
    const sessionId = body.data.sessionId ?? randomUUID();
    const turn = await chat.reply({ userId, sessionId, message, mode: memory, useFacts });
    return c.json({ sessionId, reply: turn.reply, usage: turn.usage, latencyMs: Math.round(turn.latencyMs), context: turn.context });
  });

  app.get("/users/:userId/sessions/:sessionId", async (c) => {
    const ids = z.object({ userId: Id, sessionId: Id }).safeParse(c.req.param());
    if (!ids.success) return problem(c, 400, "Invalid id");
    const session = await store.loadSession(ids.data.userId, ids.data.sessionId);
    if (session.turns.length === 0) return problem(c, 404, "Session not found");
    return c.json(session);
  });

  app.delete("/users/:userId/sessions/:sessionId", async (c) => {
    const ids = z.object({ userId: Id, sessionId: Id }).safeParse(c.req.param());
    if (!ids.success) return problem(c, 400, "Invalid id");
    await store.deleteSession(ids.data.userId, ids.data.sessionId);
    return c.body(null, 204);
  });

  // The user can always see and erase what is remembered about them.
  app.get("/users/:userId/facts", async (c) => {
    const userId = Id.safeParse(c.req.param("userId"));
    if (!userId.success) return problem(c, 400, "Invalid id");
    return c.json({ facts: await store.loadFacts(userId.data) });
  });

  app.delete("/users/:userId/facts/:key?", async (c) => {
    const userId = Id.safeParse(c.req.param("userId"));
    if (!userId.success) return problem(c, 400, "Invalid id");
    const key = c.req.param("key");
    await store.deleteFacts(userId.data, key ? [key] : undefined);
    return c.body(null, 204);
  });

  app.get("/health", async (c) => {
    const ok = ping ? await ping().catch(() => false) : true;
    return c.json({ ok }, ok ? 200 : 503);
  });

  app.onError((err, c) => {
    if (err instanceof ContextOverflowError) return problem(c, 413, err.message);
    if (err instanceof BudgetExceededError) return problem(c, 429, err.message);
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", event: "http.error", path: c.req.path, message: err.message }));
    return problem(c, 500, "Internal error");
  });

  return app;
}
