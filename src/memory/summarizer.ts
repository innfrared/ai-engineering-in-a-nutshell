import { chat } from "../llm/chat.ts";
import type { Provider } from "../llm/provider.ts";
import { countTextTokens } from "./tokens.ts";
import type { Turn } from "./types.ts";

export interface SummaryResult {
  summary: string;
  costUSD: number;
  latencyMs: number;
  calls: number;
}

const instructions = (maxWords: number) => `You maintain the running summary of a conversation between a user and an assistant.
Merge the new messages into the existing summary and return only the updated summary, at most ${maxWords} words.
Priorities, in order:
1. What the user stated about themselves and their situation: names, dates, times, numbers, places, constraints, preferences. Keep these exact.
2. Decisions made and questions still open.
3. What the assistant recommended, one short line per recommendation (e.g. "Assistant suggested Mikoan for dinner on Apr 10"), without the reasoning, prices or alternatives behind it.
Drop greetings, filler, explanations and anything superseded by a later message.
Write terse bullet points in the third person ("User…", "Assistant suggested…").`;

const render = (turns: Turn[]) => turns.map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.content}`).join("\n");

/**
 * Folds `turns` into `previous` and returns a summary of about `maxTokens` tokens at most. If the
 * result is too long it is shortened, twice at most; the context budget handles anything left.
 */
export async function summarize(provider: Provider, previous: string, turns: Turn[], maxTokens: number, tag: string): Promise<SummaryResult> {
  const maxWords = Math.floor(maxTokens * 0.7);
  let costUSD = 0;
  let latencyMs = 0;
  let calls = 0;

  const run = async (system: string, user: string) => {
    // Room for twice the target length, so an overshoot can still be shortened rather than cut off.
    const r = await chat(provider, { messages: [{ role: "system", content: system }, { role: "user", content: user }], max_completion_tokens: 2 * maxTokens + 256 }, { tag });
    costUSD += r.costUSD ?? 0;
    latencyMs += r.latencyMs;
    calls++;
    return r.text.trim();
  };

  let summary = await run(instructions(maxWords), `Existing summary:\n${previous || "(empty)"}\n\nNew messages:\n${render(turns)}`);
  // Models overshoot length instructions; shorten (at most twice) until it fits.
  for (let attempt = 0; attempt < 2 && countTextTokens(summary) > maxTokens; attempt++) {
    summary = await run(instructions(Math.floor(maxWords * 0.7)), `Existing summary:\n${summary}\n\nNew messages:\n(none, only shorten the summary)`);
  }
  return { summary, costUSD, latencyMs, calls };
}
