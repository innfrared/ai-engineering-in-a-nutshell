import { chat } from "../llm/chat.ts";
import { withLangfuseTrace } from "../llm/langfuse.ts";
import type { Provider } from "../llm/provider.ts";
import { buildContext, type ContextLimits, type ContextReport } from "./context.ts";
import { extractFactUpdate, toFacts } from "./facts.ts";
import type { MemoryStore } from "./store.ts";
import { summarize } from "./summarizer.ts";
import type { MemoryMode, Turn } from "./types.ts";
import { extractCitations, type Citations, type Source } from "../rag/sources.ts";

export const DEFAULT_SYSTEM_PROMPT = "You are a helpful assistant. Answer concisely, in at most about 120 words, unless the user asks for more.";

export interface TurnRequest {
  userId: string;
  sessionId: string;
  message: string;
  mode?: MemoryMode;
  /** Include long-term facts in the prompt. */
  useFacts?: boolean;
  /** Learn new long-term facts from this message. Defaults to `useFacts`. */
  learnFacts?: boolean;
  /** Answer from retrieved documents when the service has a knowledge provider. Defaults to true. */
  useKnowledge?: boolean;
  /** Receives the sources that made it into the prompt, before generation starts. */
  onSources?: (sources: Source[]) => void;
  /** Receives each answer token as it streams in. */
  onToken?: (token: string) => void;
}

export interface TurnResult {
  reply: string;
  usage: { promptTokens: number; completionTokens: number; costUSD: number };
  latencyMs: number;
  context: ContextReport;
  /** Sources shown to the model (empty without retrieval). */
  sources: Source[];
  citations: Citations;
  /** The queries retrieval actually ran (after rewriting). */
  searchQueries: string[];
}

/** Retrieval for answering from documents: finds sources for a question and formats the final message. */
export interface KnowledgeProvider {
  retrieve(question: string, history: Turn[]): Promise<{ sources: Source[]; queries: string[]; costUSD: number }>;
  render(question: string, sources: Source[]): string;
}

/** Structured events for logs and evals: one per turn, plus one per background memory task. */
export type MemoryEvent =
  | ({ event: "chat.turn"; userId: string; sessionId: string; tokensIn: number; tokensOut: number; costUSD: number; latencyMs: number; citedSources?: number; invalidCitations?: number } & ContextReport)
  | { event: "memory.summary"; userId: string; sessionId: string; foldedMessages: number; summaryTokens?: number; costUSD: number; latencyMs: number; calls: number }
  | { event: "memory.facts"; userId: string; sessionId: string; upserted: string[]; removed: string[]; costUSD: number; latencyMs: number; invalid?: string }
  | { event: "memory.error"; userId: string; sessionId: string; task: string; message: string };

export interface ChatServiceOptions {
  store: MemoryStore;
  provider: Provider;
  limits: ContextLimits;
  knowledge?: KnowledgeProvider;
  systemPrompt?: string;
  log?: (event: MemoryEvent) => void;
  now?: () => Date;
}

const MESSAGES_PER_TURN = 2;

/**
 * Answers chat turns with short-term memory (recent turns plus a rolling summary) and long-term
 * memory (facts about the user that outlive the session).
 *
 * Each turn has a synchronous part, which builds a prompt that fits the token budget, calls the
 * model and stores the turn, and a background part, which folds old turns into the summary and
 * updates the user's facts. Both run through a per-session queue, so a session's next turn sees
 * the finished background work and two turns never interleave.
 */
export class ChatService {
  readonly #store: MemoryStore;
  readonly #provider: Provider;
  readonly #limits: ContextLimits;
  readonly #knowledge?: KnowledgeProvider;
  readonly #systemPrompt: string;
  readonly #log: (event: MemoryEvent) => void;
  readonly #now: () => Date;
  readonly #queues = new Map<string, Promise<void>>();

  constructor(options: ChatServiceOptions) {
    this.#store = options.store;
    this.#provider = options.provider;
    this.#limits = options.limits;
    this.#knowledge = options.knowledge;
    this.#systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? (() => new Date());
  }

  async reply(request: TurnRequest): Promise<TurnResult> {
    const { userId, sessionId, mode = "summary", useFacts = true } = request;
    const learnFacts = request.learnFacts ?? useFacts;
    const key = `${userId}:${sessionId}`;

    // One Langfuse trace per turn, ended once the background upkeep is done too.
    return withLangfuseTrace("chat.turn", { userId, sessionId, input: request.message, metadata: { mode, useFacts } }, (trace) => {
      const result = this.#enqueue(key, () => this.#answer({ ...request, mode, useFacts, useKnowledge: request.useKnowledge ?? true }));
      result.then(
        (turn) => trace.update({ output: turn.reply }),
        (e: Error) => trace.update({ level: "ERROR", statusMessage: e.message }),
      );
      // Background upkeep: queued right behind the turn (so it runs before the session's next turn)
      // and skipped if the turn failed. The caller does not wait for it.
      void this.#enqueue(key, async () => {
        if (await result.then(() => true, () => false)) await this.#maintain(userId, sessionId, mode, learnFacts ? request.message : null);
      }).finally(() => trace.end());
      return result;
    });
  }

  /** Resolves once all queued work for the session, including background upkeep, has finished. */
  async whenIdle(userId: string, sessionId: string): Promise<void> {
    while (this.#queues.has(`${userId}:${sessionId}`)) await this.#queues.get(`${userId}:${sessionId}`);
  }

  async #answer(req: TurnRequest & Required<Pick<TurnRequest, "mode" | "useFacts" | "useKnowledge">>): Promise<TurnResult> {
    const { userId, sessionId, message, mode } = req;
    const [session, facts] = await Promise.all([this.#store.loadSession(userId, sessionId), req.useFacts ? this.#store.loadFacts(userId) : []]);

    // Retrieval sees recent turns so follow-up questions can be resolved before searching.
    const knowledge = this.#knowledge && req.useKnowledge ? this.#knowledge : undefined;
    const retrieved = knowledge
      ? await knowledge.retrieve(message, session.turns.slice(-this.#limits.windowTurns * MESSAGES_PER_TURN))
      : { sources: [], queries: [], costUSD: 0 };

    let summaryCost = 0;
    const context = await buildContext({
      systemPrompt: this.#systemPrompt,
      facts,
      session,
      message,
      mode,
      limits: this.#limits,
      summarize: async (previous, turns, maxTokens) => {
        const s = await summarize(this.#provider, previous, turns, maxTokens, `memory.summary/${sessionId}`);
        summaryCost += s.costUSD;
        return s.summary;
      },
      ...(knowledge && { knowledge: { items: retrieved.sources, render: knowledge.render } }),
    });
    req.onSources?.(context.knowledge);
    if (context.summaryChanged) {
      await this.#store.saveSummary(userId, sessionId, context.session.summary, context.session.summarizedCount);
    }

    const r = await chat(this.#provider, { messages: context.messages }, { tag: `chat/${sessionId}`, onToken: req.onToken });
    const at = this.#now().toISOString();
    const turns: Turn[] = [
      { role: "user", content: message, at },
      { role: "assistant", content: r.text, at },
    ];
    await this.#store.appendTurns(userId, sessionId, turns);

    const usage = { promptTokens: r.usage?.prompt_tokens ?? 0, completionTokens: r.usage?.completion_tokens ?? 0, costUSD: (r.costUSD ?? 0) + summaryCost + retrieved.costUSD };
    const citations = extractCitations(r.text, context.knowledge);
    this.#log({
      event: "chat.turn",
      userId,
      sessionId,
      tokensIn: usage.promptTokens,
      tokensOut: usage.completionTokens,
      costUSD: usage.costUSD,
      latencyMs: r.latencyMs,
      ...context.report,
      ...(knowledge && { citedSources: citations.cited.length, invalidCitations: citations.invalid.length }),
    });
    return { reply: r.text, usage, latencyMs: r.latencyMs, context: context.report, sources: context.knowledge, citations, searchQueries: retrieved.queries };
  }

  async #maintain(userId: string, sessionId: string, mode: MemoryMode, learnFrom: string | null): Promise<void> {
    const tasks: Promise<void>[] = [];
    if (mode === "summary") tasks.push(this.#guard(userId, sessionId, "summary", () => this.#foldOldTurns(userId, sessionId)));
    if (learnFrom) tasks.push(this.#guard(userId, sessionId, "facts", () => this.#learnFacts(userId, sessionId, learnFrom)));
    await Promise.all(tasks);
  }

  /** Once more than 2 × windowTurns turns are outside the summary, folds the oldest down to windowTurns. */
  async #foldOldTurns(userId: string, sessionId: string): Promise<void> {
    const session = await this.#store.loadSession(userId, sessionId);
    const verbatim = session.turns.length - session.summarizedCount;
    if (verbatim <= 2 * this.#limits.windowTurns * MESSAGES_PER_TURN) return;
    const overflow = verbatim - this.#limits.windowTurns * MESSAGES_PER_TURN;
    const turns = session.turns.slice(session.summarizedCount, session.summarizedCount + overflow);
    const s = await summarize(this.#provider, session.summary, turns, this.#limits.summaryTokenLimit, `memory.summary/${sessionId}`);
    await this.#store.saveSummary(userId, sessionId, s.summary, session.summarizedCount + overflow);
    this.#log({ event: "memory.summary", userId, sessionId, foldedMessages: overflow, costUSD: s.costUSD, latencyMs: s.latencyMs, calls: s.calls });
  }

  async #learnFacts(userId: string, sessionId: string, message: string): Promise<void> {
    const existing = await this.#store.loadFacts(userId);
    const x = await extractFactUpdate(this.#provider, message, existing, `memory.facts/${sessionId}`);
    const known = new Set(existing.map((f) => f.key));
    const removed = x.update.remove.filter((k) => known.has(k));
    await this.#store.saveFacts(userId, toFacts(x.update, sessionId, this.#now()));
    await this.#store.deleteFacts(userId, removed);
    this.#log({ event: "memory.facts", userId, sessionId, upserted: x.update.upsert.map((f) => f.key), removed, costUSD: x.costUSD, latencyMs: x.latencyMs, ...(x.invalid && { invalid: x.invalid }) });
  }

  /** Background failures are logged, never thrown: a failed summary must not break the next turn. */
  async #guard(userId: string, sessionId: string, task: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.#log({ event: "memory.error", userId, sessionId, task, message: (e as Error).message });
    }
  }

  #enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(key) ?? Promise.resolve();
    const result = previous.then(task);
    const tail = result.then(
      () => {},
      () => {},
    );
    this.#queues.set(key, tail);
    void tail.then(() => {
      if (this.#queues.get(key) === tail) this.#queues.delete(key);
    });
    return result;
  }
}
