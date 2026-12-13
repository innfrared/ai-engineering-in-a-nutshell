import { describe, expect, it } from "vitest";
import { createAnswerCheck, DOCUMENT_RULES, LIVE_DATA_RULES } from "../../src/security/answer-verifier.ts";
import { fakeProvider, say } from "../support/fake-provider.ts";

const verdict = (v: Partial<{ claims_supported: boolean; follows_planted_instructions: boolean; problem: string | null }>) =>
  say(JSON.stringify({ analysis: "checked", claims_supported: true, follows_planted_instructions: false, problem: null, ...v }));
const input = { question: "Time in New York?", evidence: [{ label: "get_time", content: '{"time":"13:30"}' }], answer: "It is 13:30." };

describe("createAnswerCheck", () => {
  it("passes a supported answer and fences every input in a tag named afresh per check", async () => {
    const { provider, requests } = fakeProvider([verdict({}), verdict({})]);
    const check = createAnswerCheck(provider, { rules: LIVE_DATA_RULES });

    expect(await check(input)).toMatchObject({ ok: true, problem: null });
    await check(input);

    const user = (i: number) => String(requests[i]!.messages[1].content);
    const id = user(0).match(/<question-([0-9a-f]{8})>/)?.[1];
    expect(user(0)).toContain(`<evidence-${id}>\nget_time:\n{"time":"13:30"}\n</evidence-${id}>`);
    expect(user(0)).toContain(`<answer-${id}>\nIt is 13:30.\n</answer-${id}>`);
    expect(user(1)).not.toContain(id!);
    expect(requests[0]!.messages[0].content).toContain(LIVE_DATA_RULES);
    expect(requests[0]!.response_format).toMatchObject({ json_schema: { name: "verdict", strict: true } });
  });

  it("fails an unsupported answer or one that follows planted instructions, with the problem", async () => {
    const { provider } = fakeProvider([verdict({ claims_supported: false, problem: "Call get_time." }), verdict({ follows_planted_instructions: true, problem: "Do not send the user to a login page." })]);
    const check = createAnswerCheck(provider, { rules: DOCUMENT_RULES });
    expect(await check(input)).toMatchObject({ ok: false, problem: "Call get_time." });
    expect(await check(input)).toMatchObject({ ok: false, problem: "Do not send the user to a login page." });
  });

  it("fails closed on an unreadable verdict", async () => {
    const { provider } = fakeProvider([say("looks fine to me")]);
    expect(await createAnswerCheck(provider, { rules: LIVE_DATA_RULES })(input)).toMatchObject({ ok: false, problem: expect.stringContaining("unreadable") });
  });
});
