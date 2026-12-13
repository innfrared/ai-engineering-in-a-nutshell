import { env } from "../config/env.ts";
import { assertWithinBudget, recordSpend } from "../llm/budget.ts";
import { embeddingCostUSD } from "../llm/pricing.ts";
import { createProvider, type Provider } from "../llm/provider.ts";
import { traceLangfuse } from "../llm/langfuse.ts";
import { writeTrace } from "../llm/trace.ts";

export interface EmbeddingResult {
  vectors: number[][];
  tokens: number;
  costUSD: number;
}

export interface Embedder {
  model: string;
  dimensions: number;
  embed(texts: string[], tag?: string): Promise<EmbeddingResult>;
}

/**
 * Embeddings through the same OpenAI-compatible client as chat: Ollama for local models, OpenAI
 * for hosted ones. Inputs are sent in batches; usage and cost are traced like any model call.
 */
export function createEmbedder(options: { provider?: Provider; model?: string; dimensions?: number; batchSize?: number } = {}): Embedder {
  const provider = options.provider ?? createProvider(env.EMBEDDING_PROVIDER);
  const model = options.model ?? env.EMBEDDING_MODEL;
  const dimensions = options.dimensions ?? env.EMBEDDING_DIMENSIONS;
  const batchSize = options.batchSize ?? 64;

  return {
    model,
    dimensions,
    async embed(texts, tag = "embed") {
      const vectors: number[][] = [];
      let tokens = 0;
      let costUSD = 0;
      for (let i = 0; i < texts.length; i += batchSize) {
        if (!provider.local) assertWithinBudget();
        const startTime = new Date();
        const started = performance.now();
        const input = texts.slice(i, i + batchSize);
        const r = await provider.client.embeddings.create({
          model,
          input,
          // Only OpenAI's text-embedding-3 models accept a dimensions parameter.
          ...(model.startsWith("text-embedding-3") && { dimensions }),
        });
        const batch = r.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
        if (batch[0] && batch[0].length !== dimensions) {
          throw new Error(`${model} returned ${batch[0].length}-dimensional vectors; EMBEDDING_DIMENSIONS is ${dimensions}`);
        }
        const cost = embeddingCostUSD(model, r.usage.prompt_tokens, provider.local) ?? 0;
        vectors.push(...batch);
        tokens += r.usage.prompt_tokens;
        costUSD += cost;
        recordSpend(cost);
        writeTrace({ tag, provider: provider.name, model, kind: "embedding", inputs: batch.length, usage: r.usage, costUSD: cost, latencyMs: performance.now() - started });
        // Vectors are left out of the output: thousands of floats per input are noise in the UI.
        traceLangfuse({ name: tag, kind: "embedding", startTime, model, input, usageDetails: { input: r.usage.prompt_tokens }, costDetails: { total: cost }, metadata: { provider: provider.name, inputs: batch.length } });
      }
      return { vectors, tokens, costUSD };
    },
  };
}
