import { zodResponseFormat } from "openai/helpers/zod";
import { z } from "zod";
import { chat } from "../../src/llm/chat.ts";
import type { Provider } from "../../src/llm/provider.ts";

const Grade = z.enum(["wrong", "partial", "correct"]).describe("correct: right and follows every instruction; partial: mostly right or one instruction missed; wrong: incorrect or ignores the task");
const Verdict = z.object({
  reasoning: z.string().describe("Brief comparison of each answer against the reference and the prompt's instructions, written before deciding"),
  grade_a: Grade,
  grade_b: Grade,
  winner: z.enum(["A", "B", "tie"]),
});

const SYSTEM = `You compare two answers to the same prompt against a reference answer.
First grade each answer on its own: is it correct against the reference, and does it follow the prompt's instructions (format, length, language)?
Then pick the better one: correctness first, then instruction following, then clarity.
Length is not a virtue. Ignore which answer comes first. Use "tie" only when they are genuinely equivalent.`;

const POINTS = { wrong: 0, partial: 1, correct: 2 } as const;

async function judgeOnce(judge: Provider, prompt: string, reference: string, a: string, b: string, tag: string) {
  const r = await chat(
    judge,
    {
      messages: [
        { role: "system", content: SYSTEM },
        {
          role: "user",
          content: `<prompt>\n${prompt}\n</prompt>\n<reference>\n${reference}\n</reference>\n<answer_a>\n${a}\n</answer_a>\n<answer_b>\n${b}\n</answer_b>`,
        },
      ],
      response_format: zodResponseFormat(Verdict, "verdict"),
      // Room for low-effort reasoning plus a short verdict; also keeps the budget reservation small.
      max_completion_tokens: 2000,
    },
    { tag },
  );
  const verdict = Verdict.parse(JSON.parse(r.text));
  return { verdict, costUSD: r.costUSD ?? 0 };
}

export interface PairVerdict {
  winner: "local" | "hosted" | "tie";
  consistent: boolean;
  reasons: string[];
  /** 0–2 per answer, the mean of its grades in the two orders. Absent in results saved before grades. */
  grades?: { local: number; hosted: number };
  costUSD: number;
}

/**
 * Pairwise judgement with position swap: each pair is judged twice, once in each order. A win
 * counts only if both orders agree; otherwise the result is a tie, because the verdict depended
 * on position rather than content. Each answer also gets a grade (wrong / partial / correct) in
 * both orders; their mean is its score, so a paired comparison can use the size of the gap.
 */
export async function judgePair(judge: Provider, prompt: string, reference: string, local: string, hosted: string, tag: string): Promise<PairVerdict> {
  const [first, second] = await Promise.all([
    judgeOnce(judge, prompt, reference, local, hosted, `${tag}/ab`),
    judgeOnce(judge, prompt, reference, hosted, local, `${tag}/ba`),
  ]);
  const fromFirst = ({ A: "local", B: "hosted", tie: "tie" } as const)[first.verdict.winner];
  const fromSecond = ({ A: "hosted", B: "local", tie: "tie" } as const)[second.verdict.winner];
  return {
    winner: fromFirst === fromSecond ? fromFirst : "tie",
    consistent: fromFirst === fromSecond,
    reasons: [first.verdict.reasoning, second.verdict.reasoning],
    grades: {
      local: (POINTS[first.verdict.grade_a] + POINTS[second.verdict.grade_b]) / 2,
      hosted: (POINTS[first.verdict.grade_b] + POINTS[second.verdict.grade_a]) / 2,
    },
    costUSD: first.costUSD + second.costUSD,
  };
}
