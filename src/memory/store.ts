import type { Fact, Session, Turn } from "./types.ts";

/** Persistence for conversations and long-term facts. Redis in production; in memory in tests. */
export interface MemoryStore {
  loadSession(userId: string, sessionId: string): Promise<Session>;
  appendTurns(userId: string, sessionId: string, turns: Turn[]): Promise<void>;
  /** Replaces the rolling summary and moves its cursor to `summarizedCount`. */
  saveSummary(userId: string, sessionId: string, summary: string, summarizedCount: number): Promise<void>;
  deleteSession(userId: string, sessionId: string): Promise<void>;

  loadFacts(userId: string): Promise<Fact[]>;
  saveFacts(userId: string, facts: Fact[]): Promise<void>;
  deleteFacts(userId: string, keys?: string[]): Promise<void>;
}
