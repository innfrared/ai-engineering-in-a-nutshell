import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { BudgetExceededError } from "../llm/budget.ts";
import type { ChatService } from "../memory/chat-service.ts";
import { ContextOverflowError } from "../memory/context.ts";
import type { MemoryStore } from "../memory/store.ts";
import { MEMORY_MODES } from "../memory/types.ts";
import type { IngestReport } from "../retrieval/ingest.ts";
import { isAwaitingApproval, runAssistant } from "../langchain/assistant.ts";
import type { Workflow } from "../langchain/workflow.ts";
import { UnknownBackendError, type Search } from "../retrieval/search.ts";
import { BACKENDS } from "../retrieval/store.ts";
import { SEARCH_MODES } from "../retrieval/types.ts";

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "1–64 characters: letters, digits, _ or -");

const ChatRequest = z.object({
  userId: Id,
  /** Omit to start a new session; the response returns its id. */
  sessionId: Id.optional(),
  message: z.string().trim().min(1).max(8000),
  memory: z.enum(MEMORY_MODES).default("summary"),
  /** Use and update long-term facts. Off for incognito-style requests. */
  useFacts: z.boolean().default(true),
  /** Answer from the indexed documents (when the server has them). */
  useKnowledge: z.boolean().default(true),
  /** Stream the answer as Server-Sent Events: sources, delta…, done. */
  stream: z.boolean().default(false),
});

const DocumentUpload = z.object({
  /** Stable identifier of the document, e.g. "workloads/pods/probes.md". Re-uploading the same path replaces it. */
  path: z.string().regex(/^[A-Za-z0-9_\-./]+\.md$/).refine((p) => !p.includes(".."), "must not contain .."),
  content: z.string().min(1).max(2_000_000),
});

/** Adds, replaces and removes single documents in the search index. */
export interface DocumentIndex {
  upsert(path: string, content: string): Promise<IngestReport>;
  remove(path: string): Promise<void>;
  chunks(path: string): Promise<{ id: string; docHash: string; text: string }[]>;
}

const SearchRequest = z.object({
  query: z.string().trim().min(1).max(2000),
  /** Omit to use the default collection. */
  collection: z.string().regex(/^[a-z0-9_]+$/).optional(),
  k: z.number().int().min(1).max(50).default(5),
  mode: z.enum(SEARCH_MODES).default("hybrid"),
  backend: z.enum(BACKENDS).default("pgvector"),
  filter: z.object({ section: z.string().regex(/^[a-z0-9-]+$/).optional() }).optional(),
  /** At most one chunk per document, so k results cover k different pages. */
  distinctDocuments: z.boolean().default(false),
});

export interface AppDependencies {
  /** Chat with memory; mounted when both are given. */
  chat?: ChatService;
  store?: MemoryStore;
  /** Semantic search; mounted when given. */
  search?: Search;
  /** Document upload; mounted when given. */
  documents?: DocumentIndex;
  /** LangGraph assistant (classify → RAG | tools, with approval before writes); mounted when given. */
  assistant?: Workflow;
  defaultCollection?: string;
  /** Readiness check for /health, e.g. pings to Redis and the databases. */
  ping?: () => Promise<boolean>;
}

const problem = (c: Context, status: 400 | 404 | 409 | 413 | 429 | 500, message: string, details?: unknown) =>
  c.json({ error: { message, ...(details !== undefined && { details }) } }, status);

export function createApp({ chat, store, search, documents, assistant, defaultCollection = "react_512", ping }: AppDependencies) {
  const app = new Hono();

  if (assistant) {
    const AssistantRequest = z.object({ threadId: Id.optional(), message: z.string().trim().min(1).max(8000) });
    const Decision = z.object({ approved: z.boolean(), comment: z.string().max(500).optional() });

    app.post("/assistant", async (c) => {
      const body = AssistantRequest.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return problem(c, 400, "Invalid request body", z.flattenError(body.error).fieldErrors);
      const threadId = body.data.threadId ?? randomUUID();
      if (await isAwaitingApproval(assistant, threadId)) return problem(c, 409, "This thread is waiting for an approval decision.");
      return c.json(await runAssistant(assistant, threadId, { message: body.data.message }));
    });

    app.post("/assistant/:threadId/decision", async (c) => {
      const threadId = Id.safeParse(c.req.param("threadId"));
      const body = Decision.safeParse(await c.req.json().catch(() => null));
      if (!threadId.success || !body.success) return problem(c, 400, "Invalid request");
      if (!(await isAwaitingApproval(assistant, threadId.data))) return problem(c, 404, "No action is waiting for approval in this thread.");
      return c.json(await runAssistant(assistant, threadId.data, { decision: body.data }));
    });
  }

  if (documents) {
    app.put("/documents", async (c) => {
      const body = DocumentUpload.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return problem(c, 400, "Invalid request body", z.flattenError(body.error).fieldErrors);
      const report = await documents.upsert(body.data.path, body.data.content);
      const changed = Object.values(report.stores).some((s) => s.written > 0);
      return c.json({ path: body.data.path, changed, chunks: report.chunks, stores: report.stores });
    });
    app.get("/documents/chunks", async (c) => {
      const path = DocumentUpload.shape.path.safeParse(c.req.query("path"));
      if (!path.success) return problem(c, 400, "Invalid path");
      return c.json({ path: path.data, chunks: await documents.chunks(path.data) });
    });
    app.delete("/documents", async (c) => {
      const path = DocumentUpload.shape.path.safeParse(c.req.query("path"));
      if (!path.success) return problem(c, 400, "Invalid path");
      await documents.remove(path.data);
      return c.body(null, 204);
    });
  }

  if (search) {
    app.post("/search", async (c) => {
      const body = SearchRequest.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return problem(c, 400, "Invalid request body", z.flattenError(body.error).fieldErrors);
      const { collection = defaultCollection, ...rest } = body.data;
      const result = await search({ ...rest, collection });
      return c.json({
        collection,
        mode: rest.mode,
        backend: rest.backend,
        hits: result.hits.map((h) => ({ docPath: h.docPath, title: h.title, headings: h.headings, section: h.section, score: h.score, text: h.text })),
        timings: { embedMs: Math.round(result.timings.embedMs), searchMs: Math.round(result.timings.searchMs) },
      });
    });
  }

  if (chat && store) mountChat(app, chat, store);

  app.get("/health", async (c) => {
    const ok = ping ? await ping().catch(() => false) : true;
    return c.json({ ok }, ok ? 200 : 503);
  });

  app.onError((err, c) => {
    if (err instanceof ContextOverflowError) return problem(c, 413, err.message);
    if (err instanceof BudgetExceededError) return problem(c, 429, err.message);
    if (err instanceof UnknownBackendError) return problem(c, 400, err.message);
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", event: "http.error", path: c.req.path, message: err.message }));
    return problem(c, 500, "Internal error");
  });

  return app;
}

function mountChat(app: Hono, chat: ChatService, store: MemoryStore) {
  app.post("/chat", async (c) => {
    const body = ChatRequest.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return problem(c, 400, "Invalid request body", z.flattenError(body.error).fieldErrors);
    const { userId, message, memory, useFacts, useKnowledge, stream } = body.data;
    const sessionId = body.data.sessionId ?? randomUUID();
    const request = { userId, sessionId, message, mode: memory, useFacts, useKnowledge };
    const citation = (s: { n: number; docPath: string; title: string; headings: string[]; url: string }) => ({ n: s.n, docPath: s.docPath, title: s.title, headings: s.headings, url: s.url });

    if (!stream) {
      const turn = await chat.reply(request);
      return c.json({
        sessionId,
        reply: turn.reply,
        sources: turn.sources.map(citation),
        citations: { cited: turn.citations.cited.map((s) => s.n), invalid: turn.citations.invalid },
        searchQueries: turn.searchQueries,
        verification: turn.verification,
        usage: turn.usage,
        latencyMs: Math.round(turn.latencyMs),
        context: turn.context,
      });
    }

    // Server-Sent Events: "sources" before the first token, "delta" per token, then "done". If the
    // answer fails verification after streaming, "retract" carries the text to show instead.
    return streamSSE(c, async (sse) => {
      let writes = Promise.resolve();
      const send = (event: string, data: unknown) => {
        writes = writes.then(() => sse.writeSSE({ event, data: typeof data === "string" ? data : JSON.stringify(data) }));
      };
      send("session", { sessionId });
      try {
        const turn = await chat.reply({ ...request, onSources: (sources) => send("sources", sources.map(citation)), onToken: (t) => send("delta", t) });
        if (turn.verification?.ok === false) send("retract", { reply: turn.reply, problem: turn.verification.problem });
        send("done", { citations: { cited: turn.citations.cited.map((s) => s.n), invalid: turn.citations.invalid }, searchQueries: turn.searchQueries, usage: turn.usage, context: turn.context });
      } catch (e) {
        send("error", { message: e instanceof ContextOverflowError || e instanceof BudgetExceededError ? e.message : "Internal error" });
      }
      await writes;
    });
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
}
