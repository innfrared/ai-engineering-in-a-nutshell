import { describe, expect, it } from "vitest";
import { ChatService } from "../../src/memory/chat-service.ts";
import { createApp } from "../../src/server/app.ts";
import { InMemoryStore } from "../support/in-memory-store.ts";
import { fakeProvider, say } from "../support/fake-provider.ts";

function app(limits = { windowTurns: 2, tokenLimit: 4000, summaryTokenLimit: 200 }) {
  const store = new InMemoryStore();
  const { provider } = fakeProvider((req) =>
    req.messages[0].content.startsWith("You maintain a small long-term profile") ? say('{"upsert":[],"remove":[]}') : say("hi there", { prompt_tokens: 30, completion_tokens: 3 }),
  );
  const chat = new ChatService({ store, provider, limits });
  return { store, http: createApp({ chat, store }) };
}

const post = (http: ReturnType<typeof app>["http"], body: unknown) =>
  http.request("/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("HTTP API", () => {
  it("POST /chat starts a session and returns usage and the context report", async () => {
    const { http } = app();
    const res = await post(http, { userId: "u1", message: "hello" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ reply: "hi there", usage: { promptTokens: 30, completionTokens: 3 }, context: { mode: "summary", tokenLimit: 4000 } });
    expect(body.sessionId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("rejects invalid bodies with field errors", async () => {
    const res = await post(app().http, { userId: "bad id!", message: "" });
    expect(res.status).toBe(400);
    expect((await res.json()).error.details).toHaveProperty("userId");
  });

  it("answers 413 when a message cannot fit the token budget", async () => {
    const res = await post(app({ windowTurns: 2, tokenLimit: 50, summaryTokenLimit: 20 }).http, { userId: "u1", message: "word ".repeat(200) });
    expect(res.status).toBe(413);
  });

  it("lets a user list and delete remembered facts", async () => {
    const { http, store } = app();
    await store.saveFacts("u1", [
      { key: "diet", value: "vegetarian", updatedAt: "2026-12-06T00:00:00Z", sessionId: "s1" },
      { key: "home_city", value: "Yerevan", updatedAt: "2026-12-06T00:00:00Z", sessionId: "s1" },
    ]);
    expect((await (await http.request("/users/u1/facts")).json()).facts).toHaveLength(2);
    expect((await http.request("/users/u1/facts/diet", { method: "DELETE" })).status).toBe(204);
    expect((await (await http.request("/users/u1/facts")).json()).facts.map((f: { key: string }) => f.key)).toEqual(["home_city"]);
    await http.request("/users/u1/facts", { method: "DELETE" });
    expect((await (await http.request("/users/u1/facts")).json()).facts).toEqual([]);
  });
});
