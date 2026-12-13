import { afterAll, describe, expect, it } from "vitest";
import { createDocumentIndex } from "../../src/retrieval/document-index.ts";
import { ingestDocuments } from "../../src/retrieval/ingest.ts";
import { parseMarkdown } from "../../src/retrieval/markdown.ts";
import { PgVectorStore } from "../../src/retrieval/pg-store.ts";
import { QdrantStore } from "../../src/retrieval/qdrant-store.ts";
import type { VectorStore } from "../../src/retrieval/store.ts";
import { createApp } from "../../src/server/app.ts";
import { fakeEmbedder } from "../support/fake-embedder.ts";

// Integration test against the docker compose databases; each backend is skipped when its database is down.
const pg = new PgVectorStore(process.env.DATABASE_URL ?? "postgres://llm:llm@127.0.0.1:5433/llm");
const qdrant = new QdrantStore(process.env.QDRANT_URL ?? "http://127.0.0.1:6335");
const available = { pgvector: await pg.ping().catch(() => false), qdrant: await qdrant.ping().catch(() => false) };
afterAll(async () => pg.close());

const chunking = { maxTokens: 60, overlapTokens: 0 };
const section = (name: string, words: number) => `## ${name}\n\n${`${name.toLowerCase()} detail `.repeat(words).trim()}.`;
// v1 has five sections; v2 keeps the title but only two, shorter sections.
const v1 = `---\ntitle: Probes\n---\n${["Liveness", "Readiness", "Startup", "Timing", "Examples"].map((s) => section(s, 40)).join("\n\n")}`;
const v2 = `---\ntitle: Probes\n---\n${["Liveness", "Readiness"].map((s) => section(s, 20)).join("\n\n")}`;

describe.each([
  ["pgvector", pg],
  ["qdrant", qdrant],
] as [keyof typeof available, VectorStore][])("idempotent ingestion on %s (integration)", (backend, store) => {
  const it_ = available[backend] ? it : it.skip;
  const collection = `idem_${backend}_${process.pid}`;
  // Each run uses its own collection; drop it so runs don't pile up tables in the shared databases.
  afterAll(async () => {
    if (available[backend]) await store.dropCollection(collection);
  });

  it_("re-uploading a document replaces its old chunks and leaves other documents alone", async () => {
    const embedder = fakeEmbedder();
    await store.ensureCollection(collection, embedder.dimensions, { rebuild: true });
    const index = createDocumentIndex({ stores: [store], embedder, collection, chunking });

    await index.upsert("other.md", "---\ntitle: Other\n---\nUnrelated content that must survive.");
    const first = await index.upsert("probes.md", v1);
    const v1Chunks = await index.chunks("probes.md");
    expect(v1Chunks.length).toBe(first.chunks);
    expect(v1Chunks.length).toBeGreaterThanOrEqual(5);

    // Same content again: nothing is embedded or written, and the stored chunks are untouched.
    const callsBefore = embedder.calls.length;
    const again = await index.upsert("probes.md", v1);
    expect(again.stores[backend]).toMatchObject({ written: 0, skipped: 1 });
    expect(embedder.calls.length).toBe(callsBefore);
    expect(await index.chunks("probes.md")).toEqual(v1Chunks);

    // A shorter new version: exactly its chunks remain, none of v1's extra chunks survive.
    const second = await index.upsert("probes.md", v2);
    const v2Chunks = await index.chunks("probes.md");
    expect(second.stores[backend]).toMatchObject({ written: 1 });
    expect(v2Chunks.length).toBe(second.chunks);
    expect(v2Chunks.length).toBeLessThan(v1Chunks.length);
    expect(v2Chunks.map((c) => c.id)).toEqual(v2Chunks.map((_, i) => `probes.md#${i}`));
    expect(new Set(v2Chunks.map((c) => c.docHash))).toEqual(new Set([parseMarkdown("probes.md", v2).hash]));
    expect(v2Chunks.some((c) => /startup|timing|examples/.test(c.text))).toBe(false);

    // The other document and the collection total reflect only current content.
    expect(await store.documentChunks(collection, "other.md")).toHaveLength(1);
    expect((await store.stats(collection)).chunks).toBe(v2Chunks.length + 1);

    // Search no longer finds text that only existed in v1.
    const [vector] = (await embedder.embed([v1Chunks.at(-1)!.text])).vectors;
    const hits = await store.search(collection, { vector: vector!, text: "examples detail", k: 10, mode: "hybrid" });
    expect(hits.every((h) => !/examples detail/.test(h.text))).toBe(true);
  });

  it_("a folder sync deletes documents that disappeared from the folder", async () => {
    const embedder = fakeEmbedder();
    const docs = ["a.md", "b.md"].map((p) => parseMarkdown(p, `---\ntitle: ${p}\n---\nContent of ${p}.`));
    await ingestDocuments(docs, { collection, chunking, embedder, stores: [store], rebuild: true, prune: true });
    const report = await ingestDocuments(docs.slice(0, 1), { collection, chunking, embedder, stores: [store], prune: true });
    expect(report.stores[backend]).toMatchObject({ written: 0, deleted: 1 });
    expect(await store.documentHashes(collection)).toEqual(new Map([["a.md", docs[0]!.hash]]));
  });

  it_("PUT /documents twice with different content keeps only the latest chunks", async () => {
    const embedder = fakeEmbedder();
    await store.ensureCollection(collection, embedder.dimensions, { rebuild: true });
    const http = createApp({ documents: createDocumentIndex({ stores: [store], embedder, collection, chunking }) });
    const put = (content: string) =>
      http.request("/documents", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "probes.md", content }) });

    expect(await (await put(v1)).json()).toMatchObject({ changed: true });
    expect(await (await put(v1)).json()).toMatchObject({ changed: false });
    const replaced = await (await put(v2)).json();
    expect(replaced).toMatchObject({ changed: true });
    const { chunks } = await (await http.request("/documents/chunks?path=probes.md")).json();
    expect(chunks).toHaveLength(replaced.chunks);
    expect((await http.request("/documents?path=probes.md", { method: "DELETE" })).status).toBe(204);
    expect((await (await http.request("/documents/chunks?path=probes.md")).json()).chunks).toEqual([]);
  });
});
