import { describe, expect, it } from "vitest";
import { checkAnswer, citationNumbers, citedPages, isRefusal, mentionsDecline } from "../../evals/rag/checks.ts";

const retrieved = ["learn/a.md", "learn/a.md", "reference/b.md", "reference/c.md", "learn/d.md"];

describe("RAG eval citation checks", () => {
  it("reads single and grouped markers once each, in order", () => {
    expect(citationNumbers("State is a snapshot [2]. Use an updater [1, 3] or [2].")).toEqual([2, 1, 3]);
    expect(citationNumbers("No markers here, only an array index arr[i].")).toEqual([]);
  });

  it("maps markers to the retrieved pages and flags numbers that match no source", () => {
    expect(citedPages("A [1]. B [2]. C [3, 9]. D [0].", retrieved)).toEqual({ pages: ["learn/a.md", "reference/b.md"], invalid: [9, 0] });
  });
});

describe("RAG eval refusal detection", () => {
  it.each([
    "The sources do not contain information about TanStack Query's staleTime.",
    "The provided sources don't cover Kubernetes liveness probes.",
    "Liveness probes are not covered in the provided documentation.",
    "There is no information about Vue computed properties in the sources.",
    "I can't answer that from the provided sources.",
  ])("recognises a refusal: %s", (answer) => {
    expect(isRefusal(answer)).toBe(true);
  });

  it("does not treat an answer that notes one missing detail as a refusal", () => {
    const answer = "Wrap the list in memo and pass the deferred value [1]. The sources do not mention a specific debounce delay.";
    expect(mentionsDecline(answer)).toBe(true);
    expect(isRefusal(answer)).toBe(false);
  });

  it("does not see a refusal in an ordinary answer", () => {
    expect(isRefusal("Call useId() and pass the result to htmlFor and id [1]. It does not change between renders [1].")).toBe(false);
    expect(isRefusal("")).toBe(false);
  });

  it("counts a decline in the first sentence even when sources are cited afterwards", () => {
    expect(isRefusal("The sources do not explain Next.js image configuration. They only describe the <img> component [2].")).toBe(true);
  });
});

describe("RAG eval answer checks", () => {
  it("passes a cited answer to an answerable question", () => {
    const c = checkAnswer("Use an updater function [3].", retrieved, ["reference/b.md"]);
    expect(c).toMatchObject({ nonEmpty: true, validCitations: true, hasCitation: true, citesExpected: true, citesOnlyExpected: true, refusalCorrect: true, pass: true, refused: false });
  });

  it("reports pages outside the labels without failing the answer", () => {
    const c = checkAnswer("See [1] and [3].", retrieved, ["reference/b.md"]);
    expect(c.citesExpected).toBe(true);
    expect(c.citesOnlyExpected).toBe(false);
    expect(c.pass).toBe(true);
  });

  it("fails invented citations, uncited answers and answers that cite only unlabelled pages", () => {
    expect(checkAnswer("Use an updater [7].", retrieved, ["reference/b.md"])).toMatchObject({ validCitations: false, pass: false, invalid: [7] });
    expect(checkAnswer("Use an updater function.", retrieved, ["reference/b.md"])).toMatchObject({ hasCitation: false, citesExpected: false, pass: false });
    expect(checkAnswer("Use an updater function [4].", retrieved, ["reference/b.md"])).toMatchObject({ citesExpected: false, pass: false });
  });

  it("expects a refusal exactly when the question is not covered", () => {
    const refusal = "The sources do not cover Kubernetes liveness probes.";
    expect(checkAnswer(refusal, retrieved, [])).toMatchObject({ refused: true, refusalCorrect: true, hasCitation: null, citesExpected: null, pass: true });
    expect(checkAnswer(refusal, retrieved, ["reference/b.md"])).toMatchObject({ refused: true, refusalCorrect: false, pass: false });
    expect(checkAnswer("Add a livenessProbe to the container spec [1].", retrieved, [])).toMatchObject({ refused: false, refusalCorrect: false, citesExpected: null, pass: false });
  });

  it("fails an empty answer", () => {
    expect(checkAnswer("  ", retrieved, ["reference/b.md"])).toMatchObject({ nonEmpty: false, pass: false });
  });
});
