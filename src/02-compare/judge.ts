import { zodResponseFormat } from "openai/helpers/zod";
import { z } from "zod";
import type { Provider } from "../lib/config.ts";
import { chat } from "../lib/llm.ts";

const Verdict = z.object({
  reasoning: z.string().describe("Brief comparison against the reference, written before deciding"),
  winner: z.enum(["A", "B", "tie"]),
});

const SYSTEM = `You compare two answers to the same prompt against a reference answer.
Judge correctness first, then whether the prompt's instructions (format, length) were followed, then clarity.
Length is not a virtue. Ignore which answer comes first. Use "tie" only when they are genuinely equivalent.`;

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
    },
    { tag },
  );
  const verdict = r.completion.choices[0]?.message.parsed;
  if (!verdict) throw new Error(`judge returned no parsed verdict: ${r.text}`);
  return { verdict, costUSD: r.costUSD ?? 0 };
}

/**
 * Pairwise judgement with position swap: each pair is judged twice with the answers in both
 * orders. A win only counts if both orders agree; otherwise it is a tie (position bias detected).
 */
export async function judgePair(judge: Provider, prompt: string, reference: string, local: string, hosted: string, tag: string) {
  const first = await judgeOnce(judge, prompt, reference, local, hosted, `${tag}/ab`);
  const second = await judgeOnce(judge, prompt, reference, hosted, local, `${tag}/ba`);
  const fromFirst = { A: "local", B: "hosted", tie: "tie" }[first.verdict.winner];
  const fromSecond = { A: "hosted", B: "local", tie: "tie" }[second.verdict.winner];
  return {
    winner: (fromFirst === fromSecond ? fromFirst : "tie") as "local" | "hosted" | "tie",
    consistent: fromFirst === fromSecond,
    reasons: [first.verdict.reasoning, second.verdict.reasoning],
    costUSD: first.costUSD + second.costUSD,
  };
}
