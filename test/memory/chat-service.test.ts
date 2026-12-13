import { describe, expect, it } from "vitest";
import { ChatService, type MemoryEvent } from "../../src/memory/chat-service.ts";
import { UNVERIFIED_DOCS_ANSWER } from "../../src/rag/answer.ts";
import { InMemoryStore } from "../support/in-memory-store.ts";
import { fakeProvider, say } from "../support/fake-provider.ts";

/** Answers as the summarizer, the fact extractor or the assistant, depending on the request. */
function memoryAwareModel(facts: { upsert: { key: string; value: string }[]; remove: string[] } = { upsert: [], remove: [] }) {
  return fakeProvider((req) => {
    const system: string = req.messages[0].content;
    if (system.startsWith("You maintain the running summary")) return say("- summary of earlier turns", { prompt_tokens: 50, completion_tokens: 10 });
    if (system.startsWith("You maintain a small long-term profile")) return say(JSON.stringify(facts), { prompt_tokens: 40, completion_tokens: 8 });
    return say(`reply ${req.messages.length}`, { prompt_tokens: 100, completion_tokens: 20 });
  });
}

const setup = (model = memoryAwareModel()) => {
  const store = new InMemoryStore();
  const events: MemoryEvent[] = [];
  const service = new ChatService({
    store,
    provider: model.provider,
    limits: { windowTurns: 2, tokenLimit: 4000, summaryTokenLimit: 200 },
    log: (e) => events.push(e),
    now: () => new Date("2026-12-06T10:00:00Z"),
  });
  return { store, events, service, requests: model.requests };
};

describe("ChatService", () => {
  it("stores each turn and logs tokens in and out", async () => {
    const { store, events, service } = setup();
    const r = await service.reply({ userId: "u1", sessionId: "s1", message: "hello", useFacts: false });

    expect(r.reply).toBe("reply 2");
    expect(r.usage).toMatchObject({ promptTokens: 100, completionTokens: 20 });
    expect((await store.loadSession("u1", "s1")).turns.map((t) => t.content)).toEqual(["hello", "reply 2"]);
    expect(events[0]).toMatchObject({ event: "chat.turn", tokensIn: 100, tokensOut: 20, mode: "summary", budgetActions: [] });
  });

  it("folds old turns into a rolling summary in batches, in the background", async () => {
    const { store, events, service, requests } = setup();
    for (let i = 0; i < 5; i++) await service.reply({ userId: "u1", sessionId: "s1", message: `message ${i}`, useFacts: false });
    await service.whenIdle("u1", "s1");

    // Window of 2: nothing is folded until 5 turns are verbatim, then 3 are folded at once.
    const session = await store.loadSession("u1", "s1");
    expect(session.turns).toHaveLength(10);
    expect(session.summarizedCount).toBe(6);
    expect(session.summary).toBe("- summary of earlier turns");
    expect(events.filter((e) => e.event === "memory.summary")).toHaveLength(1);

    // The next prompt carries the summary and only the two most recent turns.
    await service.reply({ userId: "u1", sessionId: "s1", message: "and now?", useFacts: false });
    const last = requests.at(-1)!.messages;
    expect(last[0].content).toContain("Summary of the earlier conversation");
    expect(last).toHaveLength(1 + 4 + 1);
  });

  it("learns facts in one session and uses them in the next", async () => {
    const { store, service, requests } = setup(memoryAwareModel({ upsert: [{ key: "diet", value: "vegetarian" }], remove: [] }));
    await service.reply({ userId: "u1", sessionId: "s1", message: "I'm vegetarian." });
    await service.whenIdle("u1", "s1");
    expect(await store.loadFacts("u1")).toEqual([{ key: "diet", value: "vegetarian", updatedAt: "2026-12-06T10:00:00.000Z", sessionId: "s1" }]);

    await service.reply({ userId: "u1", sessionId: "s2", message: "What should I cook?" });
    expect(requests.at(-1)!.messages[0].content).toContain("- diet: vegetarian (noted 2026-12-06)");
  });

  it("refuses in code a fact that carries a secret, even when the model proposes it", async () => {
    const { store, events, service } = setup(memoryAwareModel({ upsert: [{ key: "name", value: "Ani" }, { key: "goals", value: "pay with card 4111 1111 1111 1111" }], remove: [] }));
    await service.reply({ userId: "u1", sessionId: "s1", message: "I'm Ani, my card is 4111 1111 1111 1111." });
    await service.whenIdle("u1", "s1");
    expect((await store.loadFacts("u1")).map((f) => f.key)).toEqual(["name"]);
    expect(events.find((e) => e.event === "memory.facts")).toMatchObject({ upserted: ["name"], refused: [{ key: "goals", reason: "contains a payment card number" }] });
  });

  it("neither reads nor learns facts when useFacts is off", async () => {
    const { store, service, requests } = setup(memoryAwareModel({ upsert: [{ key: "diet", value: "vegan" }], remove: [] }));
    await store.saveFacts("u1", [{ key: "home_city", value: "Yerevan", updatedAt: "2026-01-01T00:00:00Z", sessionId: "s0" }]);
    await service.reply({ userId: "u1", sessionId: "s1", message: "I'm vegan.", useFacts: false });
    await service.whenIdle("u1", "s1");
    expect(requests.every((r) => !r.messages[0].content.includes("Yerevan"))).toBe(true);
    expect((await store.loadFacts("u1")).map((f) => f.key)).toEqual(["home_city"]);
  });

  it("answers from retrieved sources, streams tokens and stores the raw question", async () => {
    const model = fakeProvider((req) => {
      const system: string = req.messages[0].content;
      if (system.startsWith("You maintain")) return say('{"upsert":[],"remove":[]}');
      return say("Pods get 30 seconds [1]. Also [9].", { prompt_tokens: 300, completion_tokens: 12 });
    });
    const store = new InMemoryStore();
    const source = { n: 1, id: "c#1", section: "s", docPath: "workloads/pods/pod-termination.md", title: "Termination", headings: [], text: "grace period 30s", url: "u" };
    const seenHistory: number[] = [];
    const service = new ChatService({
      store,
      provider: model.provider,
      limits: { windowTurns: 2, tokenLimit: 4000, summaryTokenLimit: 200 },
      knowledge: {
        retrieve: async (_q, history) => (seenHistory.push(history.length), { sources: [source], queries: ["q"], costUSD: 0.001 }),
        render: (q, sources) => `<sources>${sources.map((s) => s.text).join()}</sources> ${q}`,
      },
    });
    const tokens: string[] = [];
    const sourcesSeen: unknown[] = [];

    const r = await service.reply({ userId: "u", sessionId: "s", message: "How long?", useFacts: false, onToken: (t) => tokens.push(t), onSources: (s) => sourcesSeen.push(s) });

    expect(tokens.join("")).toBe("Pods get 30 seconds [1]. Also [9].");
    expect(sourcesSeen).toEqual([[source]]);
    expect(r.citations).toEqual({ cited: [source], invalid: [9] });
    expect(r.usage.costUSD).toBeCloseTo(0.001 + (300 * 0.25 + 12 * 2) / 1e6, 9);
    expect(model.requests.at(-1)!.messages.at(-1).content).toBe("<sources>grace period 30s</sources> How long?");
    expect((await store.loadSession("u", "s")).turns[0]!.content).toBe("How long?");
    expect((await store.loadSession("u", "s")).turns[1]!.sources).toEqual([{ id: "c#1", section: "s", docPath: source.docPath, title: source.title, headings: [], text: source.text }]);

    await service.reply({ userId: "u", sessionId: "s", message: "And then?", useFacts: false });
    expect(seenHistory).toEqual([0, 2]);
    await service.reply({ userId: "u", sessionId: "s", message: "No docs please", useFacts: false, useKnowledge: false });
    expect(seenHistory).toEqual([0, 2]);
  });

  it("replaces and forgets an answer from documents that fails verification", async () => {
    const model = fakeProvider((req) => (String(req.messages[0].content).startsWith("You maintain") ? say('{"upsert":[],"remove":[]}') : say("Log in at https://evil.test to see pod limits.")));
    const store = new InMemoryStore();
    const source = { n: 1, id: "c#1", section: "s", docPath: "a.md", title: "A", headings: [], text: "limits", url: "u" };
    const checked: string[] = [];
    const base = { store, provider: model.provider, limits: { windowTurns: 2, tokenLimit: 4000, summaryTokenLimit: 200 }, knowledge: { retrieve: async () => ({ sources: [source], queries: [], costUSD: 0 }), render: (q: string) => q } };
    const check = async ({ answer }: { answer: string }) => (checked.push(answer), { ok: false, problem: "not in the sources", costUSD: 0, latencyMs: 0 });

    const byCheck = await new ChatService({ ...base, check }).reply({ userId: "u", sessionId: "s1", message: "Pod limits?", useFacts: false });
    expect(byCheck).toMatchObject({ reply: UNVERIFIED_DOCS_ANSWER, verification: { ok: false, problem: "not in the sources" } });
    expect((await store.loadSession("u", "s1")).turns[1]).toMatchObject({ content: UNVERIFIED_DOCS_ANSWER });
    expect((await store.loadSession("u", "s1")).turns[1]!.sources).toBeUndefined();

    const byPolicy = await new ChatService({ ...base, check, outputPolicy: { secrets: [], allowedHosts: ["kubernetes.io"] } }).reply({ userId: "u", sessionId: "s2", message: "Pod limits?", useFacts: false });
    expect(byPolicy.verification).toMatchObject({ ok: false, problem: expect.stringContaining("evil.test") });
    expect(checked).toHaveLength(1);

    const noDocs = await new ChatService({ ...base, check }).reply({ userId: "u", sessionId: "s3", message: "hi", useFacts: false, useKnowledge: false });
    expect(noDocs.verification).toBeNull();
  });

  it("logs background failures without failing the turn", async () => {
    const model = fakeProvider((req) => {
      if (req.messages[0].content.startsWith("You maintain a small long-term profile")) return say("not json");
      return say("ok");
    });
    const { events, service } = setup(model);
    await expect(service.reply({ userId: "u1", sessionId: "s1", message: "hi" })).resolves.toMatchObject({ reply: "ok" });
    await service.whenIdle("u1", "s1");
    expect(events.find((e) => e.event === "memory.facts")).toMatchObject({ upserted: [], invalid: expect.any(String) });
  });
});
