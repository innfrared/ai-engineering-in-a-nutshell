import { describe, expect, it } from "vitest";
import type { SearchRequest } from "../../src/retrieval/search.ts";
import { createApp } from "../../src/server/app.ts";

describe("POST /search", () => {
  const requests: SearchRequest[] = [];
  const http = createApp({
    defaultCollection: "k8s_512",
    search: async (req) => {
      requests.push(req);
      return { hits: [{ id: "a#0", docPath: "a.md", title: "A", section: "storage", headings: ["Intro"], text: "…", score: 0.9 }], timings: { embedMs: 5, searchMs: 3 } };
    },
  });
  const post = (body: unknown) => http.request("/search", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("applies defaults and returns hits with timings", async () => {
    const res = await post({ query: "volume snapshots" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ collection: "k8s_512", mode: "hybrid", backend: "pgvector", hits: [{ docPath: "a.md", score: 0.9 }], timings: { embedMs: 5, searchMs: 3 } });
    expect(requests[0]).toEqual({ query: "volume snapshots", collection: "k8s_512", k: 5, mode: "hybrid", backend: "pgvector", distinctDocuments: false });
  });

  it("passes mode, backend, k and filter through", async () => {
    await post({ query: "q", collection: "k8s_256", k: 10, mode: "keyword", backend: "qdrant", filter: { section: "storage" }, distinctDocuments: true });
    expect(requests.at(-1)).toEqual({ query: "q", collection: "k8s_256", k: 10, mode: "keyword", backend: "qdrant", filter: { section: "storage" }, distinctDocuments: true });
  });

  it("rejects invalid requests", async () => {
    expect((await post({ query: "q", k: 500 })).status).toBe(400);
    expect((await post({ query: "q", collection: "drop table" })).status).toBe(400);
  });

  it("does not mount chat routes when chat is not configured", async () => {
    expect((await http.request("/chat", { method: "POST", body: "{}" })).status).toBe(404);
  });
});
