import { renderFacts } from "./facts.ts";
import { countPromptTokens, countTextTokens, type PromptMessage } from "./tokens.ts";
import type { Fact, MemoryMode, Session, Turn } from "./types.ts";

export interface ContextLimits {
  /**
   * Recent turns (user + assistant pairs) kept verbatim in summary mode: at least this many, at
   * most twice as many. Folding in batches means the summary, and with it the prompt prefix,
   * changes only every `windowTurns` turns, so providers can cache the prefix in between.
   */
  windowTurns: number;
  /** Prompt tokens may not exceed this. */
  tokenLimit: number;
  summaryTokenLimit: number;
}

export interface ContextRequest {
  systemPrompt: string;
  facts: Fact[];
  session: Session;
  message: string;
  mode: MemoryMode;
  limits: ContextLimits;
  /** Folds turns into a summary. Injected so the budget logic stays testable without a model. */
  summarize: (previous: string, turns: Turn[], maxTokens: number) => Promise<string>;
}

export interface ContextReport {
  mode: MemoryMode;
  estimatedTokens: number;
  tokenLimit: number;
  turnsIncluded: number;
  summaryIncluded: boolean;
  factsIncluded: number;
  /** What the budget had to do to make the prompt fit, in order. Empty when it fit as is. */
  budgetActions: string[];
}

export interface Context {
  messages: PromptMessage[];
  report: ContextReport;
  /** The session with any summary changes made while fitting the budget; persist when `summaryChanged`. */
  session: Session;
  summaryChanged: boolean;
}

export class ContextOverflowError extends Error {}

/** One turn is a user message and the reply to it. */
const MESSAGES_PER_TURN = 2;

/**
 * Builds the prompt for one model call and guarantees it fits `limits.tokenLimit`.
 *
 * Until it fits, in order of least information lost:
 *   1. summary mode: fold the oldest verbatim turn into the summary
 *      other modes: drop the oldest turn
 *   2. shorten the summary
 *   3. drop the least recently confirmed fact
 * If the system prompt and the message alone exceed the limit, it throws ContextOverflowError.
 */
export async function buildContext(req: ContextRequest): Promise<Context> {
  const { limits, mode } = req;
  const budgetActions: string[] = [];
  let session = { ...req.session };
  let summaryChanged = false;
  let facts = [...req.facts].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  // Turns the model sees verbatim. Summary mode starts after the summary's cursor.
  let history: Turn[] = mode === "none" ? [] : mode === "full" ? session.turns : session.turns.slice(session.summarizedCount);

  // Summary mode keeps at most 2 × windowTurns verbatim. If background upkeep has not caught up,
  // fold the excess now, down to windowTurns.
  if (mode === "summary" && history.length > 2 * limits.windowTurns * MESSAGES_PER_TURN) {
    const overflow = history.length - limits.windowTurns * MESSAGES_PER_TURN;
    session = await fold(session, overflow);
    history = history.slice(overflow);
    budgetActions.push(`folded ${overflow} older messages into the summary`);
  }

  async function fold(s: Session, count: number): Promise<Session> {
    const turns = s.turns.slice(s.summarizedCount, s.summarizedCount + count);
    const summary = await req.summarize(s.summary, turns, limits.summaryTokenLimit);
    summaryChanged = true;
    return { ...s, summary, summarizedCount: s.summarizedCount + count };
  }

  const assemble = (): PromptMessage[] => {
    const system = [
      req.systemPrompt,
      facts.length > 0 && renderFacts(facts),
      mode === "summary" && session.summary && `Summary of the earlier conversation:\n${session.summary}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    return [
      { role: "system", content: system },
      ...history.map((t) => ({ role: t.role, content: t.content })),
      { role: "user", content: req.message },
    ];
  };

  let messages = assemble();
  let tokens = countPromptTokens(messages);

  while (tokens > limits.tokenLimit) {
    if (history.length > 0) {
      const count = Math.min(MESSAGES_PER_TURN, history.length);
      if (mode === "summary") {
        session = await fold(session, count);
        budgetActions.push(`over budget (${tokens} > ${limits.tokenLimit}): folded the oldest turn into the summary`);
      } else {
        budgetActions.push(`over budget (${tokens} > ${limits.tokenLimit}): dropped the oldest turn`);
      }
      history = history.slice(count);
    } else if (mode === "summary" && session.summary && countTextTokens(session.summary) > 50) {
      const target = Math.floor(countTextTokens(session.summary) / 2);
      session = { ...session, summary: await req.summarize(session.summary, [], target) };
      summaryChanged = true;
      budgetActions.push(`over budget (${tokens} > ${limits.tokenLimit}): shortened the summary to ~${target} tokens`);
    } else if (facts.length > 0) {
      const dropped = facts.pop()!;
      budgetActions.push(`over budget (${tokens} > ${limits.tokenLimit}): left out fact "${dropped.key}"`);
    } else {
      throw new ContextOverflowError(`The message needs ${tokens} prompt tokens; the limit is ${limits.tokenLimit}.`);
    }
    messages = assemble();
    tokens = countPromptTokens(messages);
  }

  return {
    messages,
    session,
    summaryChanged,
    report: {
      mode,
      estimatedTokens: tokens,
      tokenLimit: limits.tokenLimit,
      turnsIncluded: Math.ceil(history.length / MESSAGES_PER_TURN),
      summaryIncluded: mode === "summary" && Boolean(session.summary),
      factsIncluded: facts.length,
      budgetActions,
    },
  };
}
