export interface Turn {
  role: "user" | "assistant";
  content: string;
  at: string;
}

/**
 * A conversation as stored. `turns` is the full transcript and the source of truth; the summary
 * is derived from it and covers `turns[0 .. summarizedCount)`. Messages after that cursor have not
 * been summarized yet.
 */
export interface Session {
  turns: Turn[];
  summary: string;
  summarizedCount: number;
}

/** A durable statement about the user, keyed so that a later statement replaces an earlier one. */
export interface Fact {
  key: string;
  value: string;
  updatedAt: string;
  /** Session the fact was learned in, for auditing and deletion. */
  sessionId: string;
}

/**
 * How much of the conversation the model sees:
 * - none:    only the current message
 * - full:    the whole transcript
 * - summary: a rolling summary of older turns plus the most recent turns verbatim
 */
export const MEMORY_MODES = ["none", "full", "summary"] as const;
export type MemoryMode = (typeof MEMORY_MODES)[number];
