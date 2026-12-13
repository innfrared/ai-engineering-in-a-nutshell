import { AutoModelForSequenceClassification, AutoTokenizer, env as transformers } from "@huggingface/transformers";
import { join } from "node:path";
import { PROJECT_ROOT } from "../config/paths.ts";
import type { SearchHit } from "../retrieval/types.ts";

export const RERANKER_MODEL = "onnx-community/bge-reranker-v2-m3-ONNX";

/** Scores how well each chunk answers the query; higher is more relevant. */
export interface Reranker {
  score(query: string, hits: SearchHit[]): Promise<number[]>;
}

/** Orders hits by their score against the query and keeps the best `topK`. */
export async function rerank(reranker: Reranker, query: string, hits: SearchHit[], topK: number): Promise<SearchHit[]> {
  const scores = await reranker.score(query, hits);
  return hits
    .map((h, i) => ({ ...h, score: scores[i]! }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

/**
 * The last step of retrieval: reorders the candidates from search and keeps the best k.
 *
 * Embeddings compare a query and a chunk separately; a cross-encoder reads them together and
 * scores the pair, so it catches relevance that embeddings and keywords miss. That makes it too
 * slow to search a whole collection, so it only reranks a short candidate list. The model is a
 * multilingual cross-encoder, quantized to 8 bits and run locally through ONNX Runtime; it is
 * downloaded once into the model cache and loaded on first use, then shared by every request.
 */
export function createCrossEncoderReranker(options: { model?: string; cacheDir?: string; batchSize?: number } = {}): Reranker {
  const model = options.model ?? RERANKER_MODEL;
  const batchSize = options.batchSize ?? 8;
  transformers.cacheDir = options.cacheDir ?? join(PROJECT_ROOT, ".cache/models");
  let loaded: Promise<[Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>, Awaited<ReturnType<typeof AutoModelForSequenceClassification.from_pretrained>>]> | undefined;
  const load = () => (loaded ??= Promise.all([AutoTokenizer.from_pretrained(model), AutoModelForSequenceClassification.from_pretrained(model, { dtype: "q8" })]));

  return {
    async score(query, hits) {
      if (hits.length === 0) return [];
      const [tokenizer, classifier] = await load();
      const scores: number[] = [];
      for (let i = 0; i < hits.length; i += batchSize) {
        const batch = hits.slice(i, i + batchSize);
        const inputs = tokenizer(new Array(batch.length).fill(query), { text_pair: batch.map((h) => h.text), padding: true, truncation: true, max_length: 512 });
        const { logits } = await classifier(inputs);
        scores.push(...Array.from(logits.data as Float32Array));
      }
      return scores;
    },
  };
}
