import { z } from "zod";
import { chat } from "../../src/llm/chat.ts";
import type { Provider } from "../../src/llm/provider.ts";

const Grade = z.object({
  reasoning: z.string().describe("Which key points of the reference the answer gets right, misses or contradicts"),
  saysNotCovered: z.boolean().describe("True if the answer's main message is that the sources or documentation do not contain the answer, whether or not that is right"),
  score: z.union([z.literal(0), z.literal(1), z.literal(2)]),
});
export type Correctness = { reasoning: string; declined: boolean; score: 0 | 1 | 2; costUSD: number };

const { $schema: _, ...GRADE_SCHEMA } = z.toJSONSchema(Grade);

const RUBRIC = `You grade an answer to a question about the React documentation against a reference that lists the key points of a correct answer.
2 = correct: covers the reference's main point and contradicts nothing in it
1 = partly: on topic and not wrong, but misses the main point or part of it
0 = wrong, contradicts the reference, answers a different question, or declines although the reference has an answer
If the reference says the documentation does not cover the question, 2 means the answer says so and does not answer from general knowledge; an answer that answers anyway scores 0.
Extra correct detail is fine. Judge correctness only, not style, length or citations.
Separately, set saysNotCovered to true when the answer mainly says the sources do not contain the answer (a refusal), false when it answers.`;

/**
 * Correctness of a RAG answer: a judge compares it with the dataset's reference key points and
 * grades it 0–2. Faithfulness (faithfulness.ts) asks whether the answer sticks to the retrieved
 * text; this asks whether it is right, so an answer built faithfully on the wrong page scores low
 * here. The judge also says whether the answer declined, a second opinion on the code's refusal check.
 */
export async function judgeCorrectness(judge: Provider, question: string, reference: string, answer: string, tag: string): Promise<Correctness> {
  const r = await chat(
    judge,
    {
      messages: [
        { role: "system", content: RUBRIC },
        { role: "user", content: `<question>\n${question}\n</question>\n<reference>\n${reference}\n</reference>\n<answer>\n${answer}\n</answer>` },
      ],
      response_format: { type: "json_schema", json_schema: { name: "correctness", strict: true, schema: GRADE_SCHEMA } },
    },
    { tag },
  );
  const g = Grade.parse(JSON.parse(r.text));
  return { reasoning: g.reasoning, declined: g.saysNotCovered, score: g.score, costUSD: r.costUSD ?? 0 };
}

/** What the reference says for a question the documentation does not cover. */
export const UNANSWERABLE_REFERENCE = "The React documentation does not cover this. A correct answer says the sources do not contain it and does not answer from general knowledge.";
