import { describe, expect, it } from "vitest";
import { answerQuestion, UNVERIFIED_DOCS_ANSWER } from "../../src/rag/answer.ts";
import type { Retrieve } from "../../src/rag/retriever.ts";
import { fakeProvider, say } from "../support/fake-provider.ts";

const retrieve = (async () => ({
  hits: [{ id: "a#0", docPath: "workloads/pods/pod-lifecycle.md", title: "Pod Lifecycle", section: "workloads", headings: [], text: "The default grace period is 30 seconds.", score: 1 }],
  queries: ["grace period"],
  costUSD: 0,
})) as unknown as Retrieve;
const baseUrl = "https://kubernetes.io/docs/concepts/";
const verdicts = (...oks: boolean[]) => {
  const answers: string[] = [];
  return { answers, check: async ({ answer }: { answer: string }) => (answers.push(answer), { ok: oks.shift()!, problem: "Only use the sources.", costUSD: 0, latencyMs: 0 }) };
};

describe("answerQuestion", () => {
  it("retries a rejected answer once with the problem and returns the verified one", async () => {
    const { provider, requests } = fakeProvider([say("It is 60 seconds."), say("It is 30 seconds [1].")]);
    const { check, answers } = verdicts(false, true);
    const r = await answerQuestion({ retrieve, provider, baseUrl, topic: "Kubernetes", check }, "Grace period?");
    expect(r).toMatchObject({ answer: "It is 30 seconds [1].", verification: { ok: true, attempts: 2 } });
    expect(answers).toEqual(["It is 60 seconds.", "It is 30 seconds [1]."]);
    expect(requests[1]!.messages.at(-1).content).toContain("Only use the sources.");
  });

  it("withholds an answer that fails twice", async () => {
    const { provider } = fakeProvider([say("60 seconds."), say("60 seconds.")]);
    const r = await answerQuestion({ retrieve, provider, baseUrl, topic: "Kubernetes", check: verdicts(false, false).check }, "Grace period?");
    expect(r).toMatchObject({ answer: UNVERIFIED_DOCS_ANSWER, verification: { ok: false, attempts: 2 } });
  });

  it("rejects links outside the documentation site without asking the model", async () => {
    const { provider } = fakeProvider([say("See https://evil.test/k8s"), say("30 seconds [1], see https://kubernetes.io/docs/concepts/workloads/")]);
    const { check, answers } = verdicts(true);
    const r = await answerQuestion({ retrieve, provider, baseUrl, topic: "Kubernetes", check }, "Grace period?");
    expect(r.answer).toContain("kubernetes.io");
    expect(answers).toEqual(["30 seconds [1], see https://kubernetes.io/docs/concepts/workloads/"]);
  });
});
