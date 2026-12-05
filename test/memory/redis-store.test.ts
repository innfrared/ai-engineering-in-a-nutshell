import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RedisMemoryStore } from "../../src/memory/redis-store.ts";

// Integration test against the docker compose Redis. Skipped when it is not running.
const url = process.env.REDIS_URL ?? "redis://127.0.0.1:6380";
const store = await RedisMemoryStore.connect(url, 60).catch(() => null);
const userId = `test-${randomUUID()}`;

describe.skipIf(!store)("RedisMemoryStore (integration)", () => {
  beforeAll(async () => store!.deleteFacts(userId));
  afterAll(async () => {
    await store!.deleteSession(userId, "s1");
    await store!.deleteFacts(userId);
    await store!.close();
  });

  it("round-trips a transcript and its summary cursor", async () => {
    await store!.appendTurns(userId, "s1", [{ role: "user", content: "hi", at: "t1" }, { role: "assistant", content: "hello", at: "t1" }]);
    await store!.saveSummary(userId, "s1", "- greeted", 2);
    expect(await store!.loadSession(userId, "s1")).toEqual({
      turns: [{ role: "user", content: "hi", at: "t1" }, { role: "assistant", content: "hello", at: "t1" }],
      summary: "- greeted",
      summarizedCount: 2,
    });
  });

  it("upserts and deletes facts by key", async () => {
    await store!.saveFacts(userId, [{ key: "diet", value: "vegetarian", updatedAt: "t", sessionId: "s1" }]);
    await store!.saveFacts(userId, [{ key: "diet", value: "vegan", updatedAt: "t2", sessionId: "s2" }]);
    expect(await store!.loadFacts(userId)).toEqual([{ key: "diet", value: "vegan", updatedAt: "t2", sessionId: "s2" }]);
    await store!.deleteFacts(userId, ["diet"]);
    expect(await store!.loadFacts(userId)).toEqual([]);
  });
});
