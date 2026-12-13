import { afterAll, describe, expect, it } from "vitest";
import { PgVectorStore } from "../../src/retrieval/pg-store.ts";
import { QdrantStore } from "../../src/retrieval/qdrant-store.ts";
import type { VectorStore } from "../../src/retrieval/store.ts";
import type { Chunk } from "../../src/retrieval/types.ts";

// Integration tests against the docker compose databases; each is skipped when its database is down.
const pg = new PgVectorStore(process.env.DATABASE_URL ?? "postgres://llm:llm@127.0.0.1:5433/llm");
const qdrant = new QdrantStore(process.env.QDRANT_URL ?? "http://127.0.0.1:6335");
const available = {
  pgvector: await pg.ping().catch(() => false),
  qdrant: await qdrant.ping().catch(() => false),
};
afterAll(async () => pg.close());

const collection = `test_${process.pid}`;
const chunk = (docPath: string, section: string, text: string, index = 0): Chunk => ({
  id: `${docPath}#${index}`, docPath, docHash: "v1", title: docPath, section, headings: [], index, text, tokens: 10,
});
// 3-dimensional vectors make the expected nearest neighbours obvious.
const docs: [Chunk, number[]][] = [
  [chunk("a.md", "storage", "Volume snapshots copy a persistent volume"), [1, 0, 0]],
  [chunk("b.md", "storage", "Storage classes describe provisioners"), [0.9, 0.1, 0]],
  [chunk("c.md", "networking", "ExternalName maps a service to a CNAME record"), [0, 1, 0]],
  [chunk("d.md", "networking", "Ingress routes HTTP traffic"), [0, 0.9, 0.1]],
];

describe.each([
  ["pgvector", pg],
  ["qdrant", qdrant],
] as [keyof typeof available, VectorStore][])("%s store (integration)", (backend, store) => {
  const it_ = available[backend] ? it : it.skip;
  // Each run uses its own collection; drop it so runs don't pile up tables in the shared databases.
  afterAll(async () => {
    if (available[backend]) await store.dropCollection(collection);
  });

  it_("stores, searches by vector, filters, fuses keywords and replaces documents", async () => {
    await store.ensureCollection(collection, 3, { rebuild: true });
    for (const [c, v] of docs) await store.replaceDocument(collection, c.docPath, [c], [v]);
    await store.finalize(collection);
    expect((await store.stats(collection)).chunks).toBe(4);
    expect(await store.documentHashes(collection)).toEqual(new Map(docs.map(([c]) => [c.docPath, "v1"])));

    const near = await store.search(collection, { vector: [1, 0, 0], text: "", k: 2, mode: "vector" });
    expect(near.map((h) => h.docPath)).toEqual(["a.md", "b.md"]);

    const filtered = await store.search(collection, { vector: [1, 0, 0], text: "", k: 2, mode: "vector", filter: { section: "networking" } });
    expect(filtered.map((h) => h.section)).toEqual(["networking", "networking"]);

    // The vector points at storage; the keyword "CNAME" only matches c.md. Fusion must surface it.
    const hybrid = await store.search(collection, { vector: [1, 0, 0], text: "CNAME", k: 3, mode: "hybrid" });
    expect(hybrid.map((h) => h.docPath)).toContain("c.md");
    expect(hybrid[0]!.docPath).toMatch(/^(a|c)\.md$/);

    await store.replaceDocument(collection, "a.md", [{ ...docs[0]![0], docHash: "v2" }], [[1, 0, 0]]);
    await store.deleteDocuments(collection, ["d.md"]);
    const hashes = await store.documentHashes(collection);
    expect(hashes.get("a.md")).toBe("v2");
    expect(hashes.has("d.md")).toBe(false);
  });
});
