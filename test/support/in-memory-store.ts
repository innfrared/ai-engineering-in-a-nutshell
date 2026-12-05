import type { MemoryStore } from "../../src/memory/store.ts";
import type { Fact, Session, Turn } from "../../src/memory/types.ts";

/** MemoryStore with the same semantics as the Redis store, held in maps. */
export class InMemoryStore implements MemoryStore {
  readonly sessions = new Map<string, Session>();
  readonly facts = new Map<string, Map<string, Fact>>();

  async loadSession(userId: string, sessionId: string): Promise<Session> {
    const s = this.sessions.get(`${userId}:${sessionId}`);
    return s ? structuredClone(s) : { turns: [], summary: "", summarizedCount: 0 };
  }
  async appendTurns(userId: string, sessionId: string, turns: Turn[]): Promise<void> {
    const s = await this.loadSession(userId, sessionId);
    this.sessions.set(`${userId}:${sessionId}`, { ...s, turns: [...s.turns, ...turns] });
  }
  async saveSummary(userId: string, sessionId: string, summary: string, summarizedCount: number): Promise<void> {
    const s = await this.loadSession(userId, sessionId);
    this.sessions.set(`${userId}:${sessionId}`, { ...s, summary, summarizedCount });
  }
  async deleteSession(userId: string, sessionId: string): Promise<void> {
    this.sessions.delete(`${userId}:${sessionId}`);
  }
  async loadFacts(userId: string): Promise<Fact[]> {
    return [...(this.facts.get(userId)?.values() ?? [])].sort((a, b) => a.key.localeCompare(b.key));
  }
  async saveFacts(userId: string, facts: Fact[]): Promise<void> {
    const map = this.facts.get(userId) ?? new Map<string, Fact>();
    for (const f of facts) map.set(f.key, f);
    this.facts.set(userId, map);
  }
  async deleteFacts(userId: string, keys?: string[]): Promise<void> {
    if (!keys) this.facts.delete(userId);
    else for (const k of keys) this.facts.get(userId)?.delete(k);
  }
}
