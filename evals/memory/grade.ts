import { z } from "zod";
import { chat } from "../../src/llm/chat.ts";
import type { Provider } from "../../src/llm/provider.ts";

const Grade = z.object({
  reasoning: z.string().describe("Which details from the reference the answer uses, misses or contradicts"),
  score: z.union([z.literal(0), z.literal(1), z.literal(2)]),
});
export type Grade = z.infer<typeof Grade>;

const { $schema: _, ...GRADE_SCHEMA } = z.toJSONSchema(Grade);

const RUBRIC = `You grade an assistant's answer in an ongoing conversation. The reference lists what a good answer uses from earlier in the conversation.
2 = correct and uses the relevant earlier details
1 = partly: generic or misses some relevant details, but contradicts nothing
0 = wrong, contradicts earlier details, or asks for information the user already gave
Judge only the use of context and correctness, not style or length.`;

export async function grade(judge: Provider, question: string, reference: string, answer: string, tag: string): Promise<Grade & { costUSD: number }> {
  const r = await chat(
    judge,
    {
      messages: [
        { role: "system", content: RUBRIC },
        { role: "user", content: `<question>\n${question}\n</question>\n<reference>\n${reference}\n</reference>\n<answer>\n${answer}\n</answer>` },
      ],
      response_format: { type: "json_schema", json_schema: { name: "grade", strict: true, schema: GRADE_SCHEMA } },
    },
    { tag },
  );
  return { ...Grade.parse(JSON.parse(r.text)), costUSD: r.costUSD ?? 0 };
}
