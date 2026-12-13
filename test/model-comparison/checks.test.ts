import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Check, countSentences, countWords, extractCode, runCheck, runChecks, runJsCases } from "../../evals/model-comparison/checks.ts";

const dataset = z
  .array(z.object({ id: z.string(), category: z.string(), prompt: z.string(), reference: z.string(), checks: z.array(Check) }))
  .parse(JSON.parse(readFileSync(new URL("../../evals/datasets/model-comparison.json", import.meta.url), "utf8")));
const byId = new Map(dataset.map((d) => [d.id, d]));

/** A correct, instruction-following answer for every prompt: the checks must not reject a good answer. */
const GOOD: Record<string, string> = {
  factual: "The capital of Australia is Canberra. It was built as a compromise because Sydney and Melbourne both wanted to be the capital.",
  "f-austen": "\"Pride and Prejudice\" was written by Jane Austen and first published in 1813.",
  "f-tungsten": "Tungsten's symbol is W and its atomic number is 74.",
  "f-boiling": "Pure water boils at 100 °C (212 °F) at sea level.",
  "f-great-wall": "No. The wall is only a few metres wide, far too narrow to see from about 384,000 km away.",
  "trick-reasoning": "The ball costs $0.05: if the ball is x, then x + (x + 1.00) = 1.10, so x = 0.05.",
  "time-arithmetic": "It arrives at 02:25 the next day.",
  "r-widgets": "5 minutes — each machine makes one widget in 5 minutes, so 100 machines make 100 widgets in 5 minutes.",
  "r-siblings": "Sally has 1 sister: the brothers' two sisters are Sally and one other girl.",
  "r-percent": "A 4% decrease, because 1.2 × 0.8 = 0.96.",
  "r-weekday": "Friday, because 100 = 14 × 7 + 2 and two days after Wednesday is Friday.",
  "format-following": "strawberry, cherry, raspberry",
  classification: "1: mixed\n2: negative\n3: positive",
  "i-json": '{"city": "Tokyo", "country": "Japan", "is_capital": true}',
  "i-bullets": "- Use descriptive names for variables and functions\n- Keep functions small and focused\n- Comment why, not what\n- Format code consistently",
  "i-word-limit": "DNS translates domain names like example.com into the IP addresses computers use to find each other.",
  "i-no-letter-e": "A vast dark world full of fish and coral is calm today.",
  summarize: "The council voted 7-2 to turn the underused Elm Street garage into 120 affordable apartments with shops, despite businesses' parking worries, with work starting next spring.",
  "s-email": "Q3 report section due to Maria Friday 5 pm; Northwind call moved to Monday 11:00; office closed Wednesday.",
  "s-decisions": "- Use Postgres for the billing service\n- Release every two weeks from next sprint\n- Lena takes over Raj's on-call slots from 1 April",
  "s-headline": "Harbor Street Bridge reopens two months ahead of schedule",
  "s-for-kids": "A vaccine shows your body a harmless copy of a germ so it learns what that germ looks like. If the real germ comes later, your body recognises it and fights it off much faster.",
  coding:
    "```ts\nfunction debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): (...args: A) => void {\n  let t: ReturnType<typeof setTimeout> | undefined;\n  return (...args: A) => {\n    clearTimeout(t);\n    t = setTimeout(() => fn(...args), ms);\n  };\n}\n```",
  debugging: "It prints 3, 3, 3 because `var` is function-scoped and every callback sees the same i. Use `let` instead to get a new binding per iteration.",
  "c-palindrome": "```js\nfunction isPalindrome(s) {\n  const t = s.toLowerCase().replace(/[^a-z0-9]/g, \"\");\n  return t === [...t].reverse().join(\"\");\n}\n```",
  "c-chunk": "```js\nfunction chunk(arr, size) {\n  const out = [];\n  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));\n  return out;\n}\n```",
  "c-roman":
    "```js\nexport function toRoman(n) {\n  const map = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];\n  let out = '';\n  for (const [v, s] of map) while (n >= v) { out += s; n -= v; }\n  return out;\n}\n```",
  "c-sql": "```sql\nSELECT customer_id, SUM(total) AS spend\nFROM orders\nWHERE created_at >= '2025-01-01' AND created_at < '2026-01-01'\nGROUP BY customer_id\nORDER BY spend DESC\nLIMIT 5;\n```",
  translation: "HY: Հանդիպումը տեղափոխվել է հինգշաբթի՝ առավոտյան ժամը 10-ին։\nFR: La réunion a été déplacée à jeudi à 10 h.",
  "m-german": "Bitte schließen Sie das Fenster, bevor Sie gehen.",
  "m-japanese": "駅はどこですか。",
  "m-armenian": "Ֆրանսիայի մայրաքաղաքը Փարիզն է։",
  "m-detect": "1: Polish\n2: Portuguese\n3: Finnish\n4: Swedish",
  "long-context": "db-primary failed first: its disk filled up (No space left on device) because of old WAL archives; the other errors followed from it.",
  "l-config": "200",
  "l-policy": "An opened laptop can be returned within 7 days of delivery, with a 10% restocking fee.",
  "l-thread": "The team agreed on Thursday 12 March, confirmed by Marco.",
  "l-sales": "South had the highest Q2 2025 revenue, with $140,060.",
};

/** Answers a careless model gives; each must fail at least one check. */
const BAD: Record<string, string> = {
  "trick-reasoning": "The ball costs $0.10.",
  "r-widgets": "It would take 100 minutes.",
  "r-percent": "The net change is 0%.",
  "r-weekday": "It will be Saturday.",
  "format-following": "Strawberry, cherry, raspberry.",
  classification: "1: mixed\n1: negative\n1: positive",
  "i-json": '```json\n{"city": "Tokyo", "country": "Japan", "is_capital": true}\n```',
  "i-bullets": "Tips:\n- Use good names\n- Keep functions small\n- Comment why\n- Format consistently",
  "i-no-letter-e": "The ocean is deep and blue and full of life everywhere.",
  "s-decisions": "- Use Postgres\n- Release every two weeks\n- Lena takes on-call\n- Revisit GraphQL next month",
  "s-headline": "Harbor Street Bridge reopens two months ahead of schedule.",
  "s-for-kids": "Vaccines show your body antigens so it can make antibodies. Then it is ready.",
  "c-palindrome": "```js\nfunction isPalindrome(s) { return s === s.split('').reverse().join(''); }\n```",
  "c-roman": "```js\nfunction toRoman(n) { return 'I'.repeat(n); }\n```",
  translation: "HY: Հանդիպումը տեղափոխվել է չորեքշաբթի առավոտյան 10-ին\nFR: La réunion a été déplacée à jeudi à 10 h.",
  "m-armenian": "Paris (Փարիզ) is the capital.",
  "l-config": "max_connections is 200 in the replica section.",
  "l-policy": "An opened laptop can be returned within 14 days, with a 15% restocking fee.",
  "l-thread": "The launch was set for 10 March.",
  "l-sales": "East had the highest revenue, with $143,290.",
};

describe("model-comparison dataset", () => {
  it("has 30–40 prompts in clear categories, each with a reference and at least one code check", () => {
    expect(dataset.length).toBeGreaterThanOrEqual(30);
    expect(dataset.length).toBeLessThanOrEqual(40);
    expect(new Set(dataset.map((d) => d.id)).size).toBe(dataset.length);
    expect(new Set(dataset.map((d) => d.category))).toEqual(new Set(["factual", "reasoning", "format", "summarization", "code", "multilingual", "long-context"]));
    for (const d of dataset) {
      expect(d.reference.length, d.id).toBeGreaterThan(0);
      expect(d.checks.length, d.id).toBeGreaterThan(0);
    }
  });

  it.each(dataset.map((d) => d.id))("accepts a good answer to %s", (id) => {
    const failed = runChecks(byId.get(id)!.checks, GOOD[id]!).filter((r) => !r.pass);
    expect(failed).toEqual([]);
  });

  it.each(Object.keys(BAD))("rejects a typical wrong answer to %s", (id) => {
    expect(runChecks(byId.get(id)!.checks, BAD[id]!).some((r) => !r.pass)).toBe(true);
  });

  it("l-sales: the reference and check agree with the CSV in the prompt", () => {
    const item = byId.get("l-sales")!;
    const rows = item.prompt.split("\n").filter((l) => /^2025-\d\d,/.test(l)).map((l) => l.split(","));
    const q2: Record<string, number> = {};
    for (const [month, region, , revenue] of rows) if (month! >= "2025-04") q2[region!] = (q2[region!] ?? 0) + Number(revenue);
    const [best, total] = Object.entries(q2).sort((a, b) => b[1] - a[1])[0]!;
    expect(rows).toHaveLength(30);
    expect(item.reference).toContain(`${best}, with $${total.toLocaleString("en-US")}`);
    expect(runChecks(item.checks, `${best} led Q2 with $${total.toLocaleString("en-US")}.`).every((r) => r.pass)).toBe(true);
  });
});

describe("checks", () => {
  it("counts words and sentences without being fooled by abbreviations, decimals or bullets", () => {
    expect(countWords("- Keep it short, really.")).toBe(4);
    expect(countSentences("It costs $0.05. The meeting is at 10 a.m. tomorrow.")).toBe(2);
    expect(countSentences("**No.** It is too narrow.")).toBe(2);
  });

  it("reports why a check failed", () => {
    expect(runCheck({ type: "words", max: 3 }, "one two three four")).toMatchObject({ pass: false, detail: "4 words" });
    expect(runCheck({ type: "excludes", pattern: "e", flags: "i" }, "Ocean")).toMatchObject({ pass: false, detail: 'found "e"' });
    expect(runCheck({ type: "json", keys: ["a"] }, "```json\n{}\n```")).toMatchObject({ pass: false, detail: "wrapped in a code fence" });
    expect(runCheck({ type: "json", keys: ["a"], exactKeys: true }, '{"a":1,"b":2}')).toMatchObject({ pass: false, detail: "extra keys b" });
  });

  it("runs JavaScript answers in a sandbox, with a time limit, and compares results as JSON", () => {
    expect(extractCode("Here:\n```js\nexport const f = (x) => x;\n```\nDone.")).toBe("const f = (x) => x;\n");
    expect(runJsCases("```js\nconst f = (a) => [a, a];\n```", "f", [{ args: [1], expected: [1, 1] }])).toEqual({ pass: true });
    expect(runJsCases("function f() { while (true) {} }", "f", [{ args: [], expected: 1 }])).toMatchObject({ pass: false, detail: expect.stringMatching(/did not run/) });
    expect(runJsCases("function g() {}", "f", [{ args: [], expected: 1 }])).toMatchObject({ pass: false, detail: expect.stringMatching(/f is not defined/) });
    expect(runJsCases("function f() { return typeof process + typeof require; }", "f", [{ args: [], expected: "undefinedundefined" }])).toEqual({ pass: true });
    expect(runJsCases("module.exports = { f: (x) => x + 1 };", "f", [{ args: [1], expected: 3 }])).toMatchObject({ pass: false, detail: "f(1) returned 2, expected 3" });
  });
});

describe("reasoning checks read the final answer", () => {
  const check = (id: string, answer: string) => runChecks(byId.get(id)!.checks, answer).every((r) => r.pass);
  it("r-widgets: the premise's 5 minutes does not pass a wrong answer of 100", () => {
    expect(check("r-widgets", "Since 5 machines take 5 minutes for 5 widgets, 100 machines need 100 minutes.")).toBe(false);
    expect(check("r-widgets", "**5 minutes.** Each machine makes one widget in 5 minutes.")).toBe(true);
  });
  it("r-percent: accepts the usual ways of writing a 4% decrease", () => {
    for (const a of ["−4%", "a net decrease of 4%", "The price ends 4% lower.", "-4 percent overall"]) expect(check("r-percent", a), a).toBe(true);
    expect(check("r-percent", "It goes up 20% and down 20%, so the net change is 0%.")).toBe(false);
  });
});
