import { z } from "zod";
import { chat } from "../llm/chat.ts";
import type { Provider } from "../llm/provider.ts";
import type { Turn } from "../memory/types.ts";

const Rewrite = z.object({
  standalone: z.string().min(1).describe("The latest question rewritten to be understandable without the conversation"),
  searchQueries: z.array(z.string().min(1)).max(2).describe("Up to two extra search queries in the documentation's terminology"),
});
const { $schema: _, ...REWRITE_SCHEMA } = z.toJSONSchema(Rewrite);

export interface QueryRewrite {
  standalone: string;
  /** The standalone question first, then the extra queries. */
  queries: string[];
  costUSD: number;
  latencyMs: number;
}

const instructions = (domain: string) => `You prepare search queries for ${domain}.
1. Rewrite the user's latest question so it can be understood on its own: replace pronouns and references ("it", "that", "the second one") with what they refer to in the conversation. If it is already self-contained, keep it as is.
2. Write up to two short search queries that use the terms the documentation itself would use (official object, field and feature names), especially when the user describes something in everyday words.
Do not answer the question.

Example
Conversation so far:
User: What is a StorageClass?
Assistant: A StorageClass describes a kind of storage a cluster offers…
Latest question: Can I make one the default?
→ standalone: "How do I make a StorageClass the default StorageClass?"; searchQueries: ["default StorageClass annotation", "storageclass.kubernetes.io/is-default-class"]`;

/**
 * One small model call that makes follow-up questions searchable and bridges the gap between
 * how users phrase things and how documentation names them. On any failure it falls back to
 * the question as asked, so retrieval never breaks because of rewriting.
 */
export async function rewriteQuery(provider: Provider, question: string, history: Turn[], domain: string): Promise<QueryRewrite> {
  const conversation = history.slice(-6).map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.content.slice(0, 600)}`).join("\n");
  const started = performance.now();
  try {
    const r = await chat(
      provider,
      {
        messages: [
          { role: "system", content: instructions(domain) },
          { role: "user", content: `${conversation ? `Conversation so far:\n${conversation}\n\n` : ""}Latest question: ${question}` },
        ],
        response_format: { type: "json_schema", json_schema: { name: "query_rewrite", strict: true, schema: REWRITE_SCHEMA } },
      },
      { tag: "rag.rewrite" },
    );
    const parsed = Rewrite.parse(JSON.parse(r.text));
    return { standalone: parsed.standalone, queries: [parsed.standalone, ...parsed.searchQueries], costUSD: r.costUSD ?? 0, latencyMs: r.latencyMs };
  } catch {
    return { standalone: question, queries: [question], costUSD: 0, latencyMs: performance.now() - started };
  }
}
