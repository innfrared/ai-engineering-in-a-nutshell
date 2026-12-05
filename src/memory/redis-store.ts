import { createClient } from "redis";
import type { MemoryStore } from "./store.ts";
import type { Fact, Session, Turn } from "./types.ts";

const newClient = (url: string) => createClient({ url });
type RedisClient = ReturnType<typeof newClient>;

/**
 * Key layout:
 *   chat:{user}:{session}:turns    LIST  JSON turns, oldest first (the transcript)
 *   chat:{user}:{session}:summary  HASH  text, summarizedCount
 *   user:{user}:facts              HASH  fact key → JSON { value, updatedAt, sessionId }
 * Session keys get a sliding TTL; fact keys never expire.
 */
export class RedisMemoryStore implements MemoryStore {
  readonly #redis: RedisClient;
  readonly #sessionTtlSeconds: number;

  constructor(redis: RedisClient, sessionTtlSeconds: number) {
    this.#redis = redis;
    this.#sessionTtlSeconds = sessionTtlSeconds;
  }

  static async connect(url: string, sessionTtlSeconds: number): Promise<RedisMemoryStore> {
    const client = newClient(url);
    client.on("error", (err) => console.error(JSON.stringify({ level: "error", event: "redis.error", message: String(err) })));
    await client.connect();
    return new RedisMemoryStore(client, sessionTtlSeconds);
  }

  #keys(userId: string, sessionId: string) {
    const base = `chat:${userId}:${sessionId}`;
    return { turns: `${base}:turns`, summary: `${base}:summary` };
  }

  async loadSession(userId: string, sessionId: string): Promise<Session> {
    const k = this.#keys(userId, sessionId);
    const [turns, summary] = await Promise.all([this.#redis.lRange(k.turns, 0, -1), this.#redis.hGetAll(k.summary)]);
    return {
      turns: turns.map((t) => JSON.parse(t) as Turn),
      summary: summary.text ?? "",
      summarizedCount: Number(summary.summarizedCount ?? 0),
    };
  }

  async appendTurns(userId: string, sessionId: string, turns: Turn[]): Promise<void> {
    const k = this.#keys(userId, sessionId);
    await this.#redis
      .multi()
      .rPush(k.turns, turns.map((t) => JSON.stringify(t)))
      .expire(k.turns, this.#sessionTtlSeconds)
      .expire(k.summary, this.#sessionTtlSeconds)
      .exec();
  }

  async saveSummary(userId: string, sessionId: string, summary: string, summarizedCount: number): Promise<void> {
    const k = this.#keys(userId, sessionId);
    await this.#redis
      .multi()
      .hSet(k.summary, { text: summary, summarizedCount: String(summarizedCount) })
      .expire(k.summary, this.#sessionTtlSeconds)
      .exec();
  }

  async deleteSession(userId: string, sessionId: string): Promise<void> {
    const k = this.#keys(userId, sessionId);
    await this.#redis.del([k.turns, k.summary]);
  }

  async loadFacts(userId: string): Promise<Fact[]> {
    const raw = await this.#redis.hGetAll(`user:${userId}:facts`);
    return Object.entries(raw)
      .map(([key, json]) => ({ key, ...(JSON.parse(json) as Omit<Fact, "key">) }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  async saveFacts(userId: string, facts: Fact[]): Promise<void> {
    if (facts.length === 0) return;
    await this.#redis.hSet(
      `user:${userId}:facts`,
      Object.fromEntries(facts.map(({ key, ...rest }) => [key, JSON.stringify(rest)])),
    );
  }

  async deleteFacts(userId: string, keys?: string[]): Promise<void> {
    const key = `user:${userId}:facts`;
    if (!keys) await this.#redis.del(key);
    else if (keys.length > 0) await this.#redis.hDel(key, keys);
  }

  async ping(): Promise<boolean> {
    return (await this.#redis.ping()) === "PONG";
  }

  async close(): Promise<void> {
    await this.#redis.close();
  }
}
