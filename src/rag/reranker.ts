import { AutoModelForSequenceClassification, AutoTokenizer, env as transformers } from "@huggingface/transformers";
import { join } from "node:path";
import { PROJECT_ROOT } from "../config/paths.ts";
import type { SearchHit } from "../retrieval/types.ts";

/** Multilingual cross-encoder, 8-bit quantized ONNX (~570 MB, downloaded once into .cache/models). */
export const RERANKER_MODEL = "onnx-community/bge-reranker-v2-m3-ONNX";

export interface Reranker {
  rerank(query: string, hits: SearchHit[], topK: number): Promise<SearchHit[]>;
}

/**
 * Scores each (query, chunk) pair jointly with a cross-encoder running locally through ONNX
 * Runtime. Slower than vector similarity, so it only reorders a short candidate list, but it reads
 * query and passage together and catches relevance that embeddings and keywords miss.
 */
export function createCrossEncoderReranker(options: { model?: string; cacheDir?: string; batchSize?: number } = {}): Reranker {
  const model = options.model ?? RERANKER_MODEL;
  const batchSize = options.batchSize ?? 8;
  transformers.cacheDir = options.cacheDir ?? join(PROJECT_ROOT, ".cache/models");
  let loaded: Promise<[Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>, Awaited<ReturnType<typeof AutoModelForSequenceClassification.from_pretrained>>]> | undefined;
  const load = () => (loaded ??= Promise.all([AutoTokenizer.from_pretrained(model), AutoModelForSequenceClassification.from_pretrained(model, { dtype: "q8" })]));

  return {
    async rerank(query, hits, topK) {
      if (hits.length === 0) return [];
      const [tokenizer, classifier] = await load();
      const scores: number[] = [];
      for (let i = 0; i < hits.length; i += batchSize) {
        const batch = hits.slice(i, i + batchSize);
        const inputs = tokenizer(new Array(batch.length).fill(query), { text_pair: batch.map((h) => h.text), padding: true, truncation: true, max_length: 512 });
        const { logits } = await classifier(inputs);
        scores.push(...Array.from(logits.data as Float32Array));
      }
      return hits
        .map((h, i) => ({ ...h, score: scores[i]! }))
        .sort((a, b) => b.score - a.score)
        .slice(0, topK);
    },
  };
}
