import { describe, expect, it } from "vitest";
import { ChatService } from "../../src/memory/chat-service.ts";
import { createApp } from "../../src/server/app.ts";
import { InMemoryStore } from "../support/in-memory-store.ts";
import { fakeProvider, say } from "../support/fake-provider.ts";

describe("POST /chat with stream: true", () => {
  it("sends session, sources, deltas and done as Server-Sent Events", async () => {
    const store = new InMemoryStore();
    const { provider } = fakeProvider((req) => (req.messages[0].content.startsWith("You maintain") ? say('{"upsert":[],"remove":[]}') : say("Thirty seconds [1].")));
    const source = { n: 1, id: "a#0", section: "s", docPath: "a.md", title: "A", headings: ["H"], text: "t", url: "https://x/a/" };
    const chat = new ChatService({
      store,
      provider,
      limits: { windowTurns: 2, tokenLimit: 4000, summaryTokenLimit: 200 },
      knowledge: { retrieve: async () => ({ sources: [source], queries: ["q"], costUSD: 0 }), render: (q) => q },
    });
    const res = await createApp({ chat, store }).request("/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "u", message: "How long?", stream: true }),
    });

    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = [...(await res.text()).matchAll(/event: (\w+)\ndata: (.*)\n/g)].map((m) => [m[1]!, m[2]!] as const);
    const names = events.map(([e]) => e);
    expect(names[0]).toBe("session");
    expect(names[1]).toBe("sources");
    expect(names.at(-1)).toBe("done");
    expect(events.filter(([e]) => e === "delta").map(([, d]) => d).join("")).toBe("Thirty seconds [1].");
    expect(JSON.parse(events[1]![1])).toEqual([{ n: 1, docPath: "a.md", title: "A", headings: ["H"], url: "https://x/a/" }]);
    expect(JSON.parse(events.at(-1)![1])).toMatchObject({ citations: { cited: [1], invalid: [] } });
  });
});
