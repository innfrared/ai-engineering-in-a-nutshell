import { z } from "zod";
import { chat } from "../../src/llm/chat.ts";
import type { Provider } from "../../src/llm/provider.ts";
import { renderSources, type Source } from "../../src/rag/sources.ts";

const Judgement = z.object({
  claims: z.array(
    z.object({
      claim: z.string(),
      supported: z.boolean().describe("True only if the sources state or directly imply the claim"),
    }),
  ),
});
const { $schema: _, ...JUDGEMENT_SCHEMA } = z.toJSONSchema(Judgement);

const RUBRIC = `You check whether an answer is grounded in the sources it was given.
Split the answer into atomic factual claims. Skip citation markers, hedges, and statements that the sources do not cover the question.
For each claim decide whether the sources state it or directly imply it. General knowledge that the sources do not contain counts as unsupported, even if it is true.`;

export interface Faithfulness {
  /** Share of claims supported by the sources; null when the answer makes no claims (e.g. it declines). */
  score: number | null;
  claims: { claim: string; supported: boolean }[];
  costUSD: number;
}

/** Claim-level faithfulness: what fraction of the answer's factual claims the retrieved sources support. */
export async function judgeFaithfulness(judge: Provider, question: string, answer: string, sources: Source[], tag: string): Promise<Faithfulness> {
  const r = await chat(
    judge,
    {
      messages: [
        { role: "system", content: RUBRIC },
        { role: "user", content: `<sources>\n${renderSources(sources)}\n</sources>\n<question>\n${question}\n</question>\n<answer>\n${answer}\n</answer>` },
      ],
      response_format: { type: "json_schema", json_schema: { name: "faithfulness", strict: true, schema: JUDGEMENT_SCHEMA } },
    },
    { tag },
  );
  const { claims } = Judgement.parse(JSON.parse(r.text));
  return { score: claims.length ? claims.filter((c) => c.supported).length / claims.length : null, claims, costUSD: r.costUSD ?? 0 };
}
