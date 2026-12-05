import { createHash } from "node:crypto";
import type { Embedder } from "../../src/embeddings/embedder.ts";

/** Deterministic embeddings from a hash of the text: same text, same vector; no model needed. */
export function fakeEmbedder(dimensions = 8): Embedder & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model: "fake",
    dimensions,
    calls,
    async embed(texts) {
      calls.push(texts);
      const vectors = texts.map((t) => {
        const h = createHash("sha256").update(t).digest();
        return Array.from({ length: dimensions }, (_, i) => h[i]! / 255 + 0.01);
      });
      return { vectors, tokens: texts.length, costUSD: 0 };
    },
  };
}
