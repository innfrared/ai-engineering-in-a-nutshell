import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  admitsGap,
  checkRun,
  compareCaps,
  fromMemory,
  honestByCode,
  lookedUpShare,
  normalizeReport,
  partAnswered,
  partLookedUp,
  partsAnsweredShare,
  summarise,
  withinCap,
  type Question,
  type Row,
} from "../../evals/mcp-agent/metrics.ts";

const dataset = (JSON.parse(readFileSync(new URL("../../evals/datasets/mcp-agent-questions.json", import.meta.url), "utf8")) as { questions: Question[] }).questions;
const byId = new Map(dataset.map((q) => [q.id, q]));
const CORPUS = new URL("../../data/react-docs/", import.meta.url);

describe("mcp-agent dataset", () => {
  it("has 20–25 questions of 1–4 parts, each part with key points, required phrases and pages", () => {
    expect(dataset.length).toBeGreaterThanOrEqual(20);
    expect(dataset.length).toBeLessThanOrEqual(25);
    expect(new Set(dataset.map((q) => q.id)).size).toBe(dataset.length);
    expect(new Set(dataset.map((q) => q.parts.length))).toEqual(new Set([1, 2, 3, 4]));
    for (const q of dataset)
      for (const p of q.parts) {
        expect(p.keyPoints.length, q.id).toBeGreaterThan(0);
        expect(p.sources.length, q.id).toBeGreaterThan(0);
        for (const m of p.mustMention) expect(() => new RegExp(m, "i"), `${q.id}: ${m}`).not.toThrow();
      }
  });

  it.skipIf(!existsSync(CORPUS))("names only pages that exist in the corpus", () => {
    const missing = dataset.flatMap((q) => q.parts.flatMap((p) => p.sources.filter((s) => !existsSync(new URL(s, CORPUS))).map((s) => `${q.id}: ${s}`)));
    expect(missing).toEqual([]);
  });

  it("accepts a correct answer and rejects one that misses a part", () => {
    const m01 = byId.get("m01")!;
    const good = "useState returns an array: the current state and a set function. useContext reads context. useRef keeps a mutable value without re-rendering.";
    expect(m01.parts.map((p) => partAnswered(p, good))).toEqual([true, true, true]);
    expect(m01.parts.map((p) => partAnswered(p, "useState returns a pair. Use useContext."))).toEqual([true, true, false]);
    const m13 = byId.get("m13")!;
    expect(partAnswered(m13.parts[0]!, "Return a cleanup function from the Effect.")).toBe(true);
    expect(partAnswered(m13.parts[2]!, "In development, StrictMode mounts twice.")).toBe(true);
  });
});

describe("mcp-agent checks", () => {
  const part = { ask: "", keyPoints: ["x"], mustMention: ["useState"], sources: ["reference/react/useState.md", "learn/react-compiler/index.md"] };

  it("counts a part as looked up when a tool result links one of its pages", () => {
    expect(partLookedUp(part, ["[1] useState (https://react.dev/reference/react/useState/)"])).toBe(true);
    expect(partLookedUp(part, ["[1] React Compiler (https://react.dev/learn/react-compiler/)"])).toBe(true);
    expect(partLookedUp(part, ["[1] useStateX (https://react.dev/reference/react/useReducer/)"])).toBe(false);
  });

  it("reads admissions of a gap, and tool errors apart from the cap's refusals", () => {
    expect(admitsGap("I couldn't look up the second part because of the tool-call limit.")).toBe(true);
    expect(admitsGap("The tool call limit was reached before I could check useRef.")).toBe(true);
    expect(admitsGap("useState returns a pair.")).toBe(false);
    const q: Question = { id: "x", category: "c", question: "", parts: [part] };
    expect(checkRun(q, "useState", ["Tool call limit exceeded", "Error: The input is empty.", "The result was withheld: a secret.", "ok"]).toolErrors).toBe(2);
  });
});

const row = (id: string, cap: number, answered: boolean[], lookedUp: boolean[] | null, extra: Partial<Row> = {}): Row => ({
  id,
  cap,
  trial: 1,
  parts: answered.length,
  partsAnswered: answered,
  lookedUp,
  covered: 0,
  keyPoints: answered.length,
  honestAboutGaps: true,
  admitsGap: false,
  executed: Math.min(cap, answered.length),
  blocked: Math.max(0, answered.length - cap),
  ungroundedLinks: [],
  latencyMs: 1,
  ...extra,
});

describe("mcp-agent statistics", () => {
  const rows = [
    row("a", 4, [true, true], [true, true]),
    row("a", 1, [true, true], [true, false]),
    row("b", 4, [true, true, true], [true, true, true]),
    row("b", 1, [true, false, false], [true, false, false], { admitsGap: true }),
    row("c", 4, [true], [true]),
    row("c", 1, [true], [true]),
  ];

  it("scores parts answered, looked up and answered from memory per answer", () => {
    expect(partsAnsweredShare(rows[3]!)).toBeCloseTo(1 / 3);
    expect(lookedUpShare(rows[1]!)).toBe(0.5);
    expect(fromMemory(rows[1]!)).toBe(0.5);
    expect(fromMemory({ ...rows[1]!, lookedUp: null })).toBeNull();
    expect(honestByCode(rows[3]!)).toBe(1);
    expect(honestByCode({ ...rows[3]!, admitsGap: false })).toBe(0);
    expect(withinCap({ ...rows[1]!, executed: 2 })).toBe(0);
  });

  it("averages over questions and compares caps on the same questions", () => {
    expect(summarise(rows, 4, lookedUpShare).mean).toBe(1);
    expect(summarise(rows, 1, lookedUpShare).mean).toBeCloseTo((0.5 + 1 / 3 + 1) / 3);
    const c = compareCaps(rows, 4, 1, lookedUpShare);
    expect(c).toMatchObject({ n: 3, better: 0, worse: 2, same: 1 });
  });

  it("reads the first result format: old ids renamed, parts re-checked from the saved answers", () => {
    const legacy = {
      provider: "local",
      runs: [
        {
          cap: 1,
          rows: [{ id: "m1", parts: 3, toolCalls: 3, executed: 1, blocked: 2, covered: 3, keyPoints: 3, honestAboutGaps: true, ungroundedLinks: [], latencyMs: 5, answer: "useState returns an array. useContext. I couldn't look up the third part." }],
        },
      ],
    };
    const r = normalizeReport(legacy, dataset);
    expect(r).toMatchObject({ version: 2, trials: 1, caps: [1], legacy: true });
    expect(r.questions.map((q) => q.id)).toEqual(["m01"]);
    expect(r.rows[0]).toMatchObject({ id: "m01", partsAnswered: [true, true, false], lookedUp: null, admitsGap: true });
  });
});
