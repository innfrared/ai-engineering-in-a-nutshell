import { describe, expect, it } from "vitest";
import { buildContext, ContextOverflowError, type ContextRequest } from "../../src/memory/context.ts";
import { countPromptTokens } from "../../src/memory/tokens.ts";
import type { Fact, Turn } from "../../src/memory/types.ts";

const turn = (i: number, words = 5): Turn[] => [
  { role: "user", content: `question ${i} ${"word ".repeat(words)}`.trim(), at: "" },
  { role: "assistant", content: `answer ${i} ${"word ".repeat(words)}`.trim(), at: "" },
];
const turns = (n: number, words?: number) => Array.from({ length: n }, (_, i) => turn(i, words)).flat();
const fact = (key: string, updatedAt: string): Fact => ({ key, value: "x", updatedAt, sessionId: "s" });

const summaries: string[][] = [];
const request = (over: Partial<ContextRequest>): ContextRequest => ({
  systemPrompt: "Be helpful.",
  facts: [],
  session: { turns: [], summary: "", summarizedCount: 0 },
  message: "next question",
  mode: "summary",
  limits: { windowTurns: 2, tokenLimit: 10_000, summaryTokenLimit: 100 },
  summarize: async (previous, folded) => {
    summaries.push(folded.map((t) => t.content));
    return `${previous} +${folded.length}`.trim();
  },
  ...over,
});

describe("buildContext", () => {
  it("sends only the current message in none mode, and everything in full mode", async () => {
    const session = { turns: turns(3), summary: "", summarizedCount: 0 };
    const none = await buildContext(request({ mode: "none", session }));
    const full = await buildContext(request({ mode: "full", session }));
    expect(none.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(full.messages).toHaveLength(1 + 6 + 1);
    expect(full.report).toMatchObject({ turnsIncluded: 3, summaryIncluded: false, budgetActions: [] });
  });

  it("uses the summary plus the turns after its cursor in summary mode", async () => {
    const session = { turns: turns(3), summary: "user likes tea", summarizedCount: 2 };
    const ctx = await buildContext(request({ session }));
    expect(ctx.messages[0]!.content).toContain("Summary of the earlier conversation:\nuser likes tea");
    expect(ctx.messages[1]!.content).toBe("question 1 word word word word word");
    expect(ctx.report).toMatchObject({ turnsIncluded: 2, summaryIncluded: true });
  });

  it("folds down to the window once more than twice the window is verbatim", async () => {
    const within = await buildContext(request({ session: { turns: turns(4), summary: "", summarizedCount: 0 } }));
    expect(within.summaryChanged).toBe(false);
    expect(within.report.turnsIncluded).toBe(4);

    const session = { turns: turns(5), summary: "", summarizedCount: 0 };
    const ctx = await buildContext(request({ session }));
    expect(ctx.summaryChanged).toBe(true);
    expect(ctx.session.summarizedCount).toBe(6);
    expect(ctx.report.turnsIncluded).toBe(2);
    expect(ctx.report.budgetActions[0]).toMatch(/folded 6 older messages/);
  });

  it("folds the oldest turns until the prompt fits the token limit", async () => {
    const session = { turns: turns(2, 200), summary: "", summarizedCount: 0 };
    const unconstrained = await buildContext(request({ session }));
    const limit = unconstrained.report.estimatedTokens - 100;
    const ctx = await buildContext(request({ session, limits: { windowTurns: 2, tokenLimit: limit, summaryTokenLimit: 100 } }));
    expect(ctx.report.estimatedTokens).toBeLessThanOrEqual(limit);
    expect(countPromptTokens(ctx.messages)).toBe(ctx.report.estimatedTokens);
    expect(ctx.report.turnsIncluded).toBe(1);
    expect(ctx.report.budgetActions).toEqual([expect.stringMatching(/folded the oldest turn into the summary/)]);
  });

  it("drops the oldest turns instead in full mode", async () => {
    const session = { turns: turns(3, 200), summary: "", summarizedCount: 0 };
    const ctx = await buildContext(request({ mode: "full", session, limits: { windowTurns: 2, tokenLimit: 900, summaryTokenLimit: 100 } }));
    expect(ctx.report.estimatedTokens).toBeLessThanOrEqual(900);
    expect(ctx.summaryChanged).toBe(false);
    expect(ctx.report.budgetActions.every((a) => a.includes("dropped the oldest turn"))).toBe(true);
  });

  it("leaves out the least recently confirmed facts when history is gone", async () => {
    const facts = [fact("old_fact", "2026-01-01T00:00:00Z"), fact("new_fact", "2026-06-01T00:00:00Z")];
    const withFacts = await buildContext(request({ mode: "none", facts }));
    const ctx = await buildContext(request({ mode: "none", facts, limits: { windowTurns: 2, tokenLimit: withFacts.report.estimatedTokens - 1, summaryTokenLimit: 100 } }));
    expect(ctx.report.factsIncluded).toBe(1);
    expect(ctx.messages[0]!.content).toContain("new fact");
    expect(ctx.report.budgetActions).toEqual([expect.stringMatching(/left out fact "old_fact"/)]);
  });

  it("puts knowledge in the last message and drops the lowest-ranked items to fit", async () => {
    const items = ["first source " + "word ".repeat(150), "second source " + "word ".repeat(150), "third source " + "word ".repeat(150)];
    const knowledge = { items: items as unknown[], render: (message: string, kept: unknown[]) => `${kept.join("\n")}\n\nQuestion: ${message}` };
    const all = await buildContext(request({ mode: "none", knowledge }));
    expect(all.messages.at(-1)!.content).toContain("third source");
    expect(all.messages[0]!.content).not.toContain("source");

    const limit = all.report.estimatedTokens - 100;
    const fitted = await buildContext(request({ mode: "none", knowledge, limits: { windowTurns: 2, tokenLimit: limit, summaryTokenLimit: 100 } }));
    expect(fitted.knowledge).toEqual(items.slice(0, 2));
    expect(fitted.report).toMatchObject({ knowledgeIncluded: 2, budgetActions: [expect.stringMatching(/lowest-ranked source/)] });
  });

  it("refuses a message that cannot fit on its own", async () => {
    await expect(buildContext(request({ message: "word ".repeat(500), limits: { windowTurns: 2, tokenLimit: 100, summaryTokenLimit: 50 } }))).rejects.toBeInstanceOf(ContextOverflowError);
  });
});
