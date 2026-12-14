import { env } from "../../src/config/env.ts";
import { PRICES } from "../../src/llm/pricing.ts";
import { formatMs, formatUSD, mark, paint, printHeader, printTable, progressPrefix, SEPARATOR, shortPath, sum, textWidth, wrapText, type Cell, type Style } from "../terminal.ts";
import type { LabelCheck } from "./labels.ts";
import {
  compareOn,
  isAnswerable,
  questionScores,
  summarizeFollowUps,
  summarizeVariant,
  type AnswerRun,
  type FullReport,
  type GoldenQuestion,
  type Interval,
  type PairedMetric,
  type RetrievalSettings,
  type VariantResult,
  type VariantSummary,
} from "./results.ts";

/**
 * Terminal output for the RAG eval. The report opens with what was found, in sentences derived
 * from the numbers, then prints the evidence: retrieval and answer tables with 95% intervals, the
 * paired comparisons between configurations, results by question category and per question.
 * --answers adds every answer with its citations and the judge's reasons.
 */

// ── shared ──────────────────────────────────────────────────────────────────────────────────────

const modelName = (described?: string) => (described ?? "–").replace(/^\w+:/, "");
const pct = (x: number | null | undefined) => (x === null || x === undefined ? "–" : `${Math.round(x * 100)}%`);
const points = (x: number) => `${x >= 0 ? "+" : ""}${Math.round(x * 100)} points`;
const ratio = ([k, n]: [number, number]) => (n ? `${k}/${n}` : "–");
const dated = (date?: string) => (date ? `${date.slice(0, 16).replace("T", " ")} UTC` : "");
const printNote = (text: string) => wrapText(text, "  ", Infinity, textWidth()).forEach((l) => console.log(paint("dim", l)));
const heading = (title: string, detail = "") => {
  console.log();
  console.log(paint("bold", title) + (detail ? paint("dim", `  ·  ${detail}`) : ""));
};
/** Label/value lines, the value wrapped so continuation lines stay under it. */
function printLines(lines: [string, string][]) {
  if (!lines.length) return;
  const width = Math.max(...lines.map(([l]) => l.length)) + 2;
  for (const [label, text] of lines) {
    wrapText(text, "", Infinity, textWidth() - width - 2).forEach((x, i) => console.log(`  ${i ? " ".repeat(width) : paint("bold", label.padEnd(width))}${x}`));
  }
}
const footer = (parts: (string | undefined | false)[]) => {
  console.log();
  console.log(paint("dim", `  ${parts.filter(Boolean).join("  ·  ")}`));
  console.log();
};
/** A document path, shortened to what tells pages apart. */
const page = (path: string) => path.replace(/^reference\//, "").replace(/\.md$/, "");
const shareStyle = (x: number | null): Style => (x === null ? "dim" : x >= 0.9 ? "green" : x >= 0.7 ? "yellow" : "red");
const withCI = (x: Interval): Cell => (x.value === null ? ["–", "dim"] : `${pct(x.value)} ${paint("dim", `(${pct(x.interval![0])}–${pct(x.interval![1])})`)}`);
/** ● all / ◐ some / ○ none, for a 0–1 share. */
const dot = (x: number | null) => (x === null ? paint("dim", "·") : x >= 0.999 ? paint("green", "●") : x > 0 ? paint("yellow", "◐") : paint("red", "○"));
const grade = (score: number | null) => (score === null ? paint("dim", "–") : dot(score / 2));

export const CATEGORY_LABEL: Record<string, string> = {
  paraphrase: "everyday wording, no API names",
  identifier: "names the API",
  concept: "an explanation, often across pages",
  unanswerable: "the docs do not cover it; the answer should say so",
};
export const KIND_LABEL: Record<string, string> = {
  "follow-up": "refers back with it/that",
  clarification: "narrows or corrects the previous question",
  "topic-switch": "a new subject; the last turn must not pull retrieval back",
};

/** Pairs of variants that differ in one setting, compared question by question. */
export const COMPARISONS: { from: string; to: string; change: string }[] = [
  { from: "baseline", to: "rerank", change: "Reranking" },
  { from: "rerank", to: "rerank+context", change: "Context" },
  // The earlier design, kept for --report on the Kubernetes results.
  { from: "rerank", to: "rerank+rewrite", change: "Rewriting" },
  { from: "rerank+context", to: "k3", change: "k 5 → 3" },
  { from: "rerank+context", to: "k10", change: "k 5 → 10" },
];

export function describeOptions(o: RetrievalSettings) {
  return [
    `${o.mode} search`,
    o.rerank ? `cross-encoder rerank ${o.candidates ?? "?"} → ${o.k}` : `top ${o.k}`,
    o.context ? "follows the conversation" : "",
    o.rewrite ? "query rewriting (1 LLM call)" : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/** The configuration the app serves (rerank + context, k = 5), or the closest one in the file. */
function servedVariant(results: VariantResult[]) {
  return results.find((r) => r.variant === "rerank+context") ?? results.filter((r) => r.options.k === 5).at(-1) ?? results.at(-1)!;
}
const hasAnswers = (r: FullReport) => r.results.some((v) => v.rows.some((x) => x.answers?.length));

// ── header and test data ────────────────────────────────────────────────────────────────────────

export function printRagHeader(r: Pick<FullReport, "corpus" | "collection" | "backend" | "generator" | "judge" | "repeats" | "questions" | "followUpQuestions" | "results">) {
  const answerable = r.questions.filter(isAnswerable).length;
  const unanswerable = r.questions.length - answerable;
  const answers = r.generator !== "none" && r.repeats > 0;
  const judged = !r.results.some((v) => v.rows.length) || r.results.some((v) => v.rows.some((x) => x.answers?.some((a) => a.correctness !== null)));
  printHeader("RAG evaluation", `${answerable} golden questions${unanswerable ? ` + ${unanswerable} the docs do not cover` : ""} + ${r.followUpQuestions.length} follow-up conversations`, [
    ["corpus", "blue", r.corpus.split(",")[0]!],
    ["index", "blue", `${r.collection} on ${r.backend ?? "pgvector"}`],
    ["generator", "green", answers ? `${modelName(r.generator)}${paint("dim", "  through the chat pipeline, with each variant's sources")}` : paint("dim", "none (--no-answers: retrieval only)")],
    ["judge", "magenta", answers ? `${modelName(r.judge)}${paint("dim", `  ${judged ? "correctness 0–2 against reference key points · " : ""}faithfulness claim by claim against the sources`)}` : paint("dim", "none")],
    ["checks", "cyan", answers ? `in code: every [n] is a retrieved source · cited pages are expected pages · declines exactly the questions the docs do not cover` : paint("dim", "none")],
    ["repeats", "dim", answers ? `${r.repeats} answer${r.repeats === 1 ? "" : "s"} per question; intervals are 95% bootstrap over questions` : "retrieval is deterministic; intervals are 95% bootstrap over questions"],
    ...r.results.map((v): [string, Style, string] => [v.variant, "yellow", describeOptions(v.options)]),
  ]);
}

/** The test data: every question with its category and labelled pages, and every conversation. */
export function printTestData(r: Pick<FullReport, "questions" | "followUpQuestions">) {
  heading("The questions", "with the pages labelled as answering them");
  for (const category of [...Object.keys(CATEGORY_LABEL), ...new Set(r.questions.map((q) => q.category).filter((c) => !(c in CATEGORY_LABEL)))]) {
    const qs = r.questions.filter((q) => q.category === category);
    if (!qs.length) continue;
    console.log(paint("dim", `  ${category}: ${CATEGORY_LABEL[category] ?? "no category in this dataset"} (${qs.length})`));
    for (const q of qs) {
      console.log(`  ${paint("bold", q.id.padEnd(4))} ${q.question}`);
      console.log(paint("dim", `       ${isAnswerable(q) ? `expected: ${q.expectedSources.map(page).join(", ")}` : "expected: none, the answer should decline"}`));
    }
  }
  if (!r.followUpQuestions.length) return;
  heading("The follow-up conversations", "earlier questions → the question scored, with its labelled pages");
  for (const q of r.followUpQuestions) {
    const before = q.history.map((h) => paint("dim", `"${h}" →`)).join(" ");
    wrapText(`${before} "${q.question}" ${paint("dim", `(${q.kind})`)}`, "", Infinity, textWidth() - 8).forEach((l, i) => console.log(`  ${i ? "     " : paint("bold", q.id.padEnd(4))} ${l}`));
    console.log(paint("dim", `       expected: ${q.expectedSources.map(page).join(", ")}`));
  }
}

// ── live lines ──────────────────────────────────────────────────────────────────────────────────

/** The line left behind once a variant's retrieval is done. */
export function variantLine(v: VariantResult, questions: GoldenQuestion[]) {
  const s = summarizeVariant(v, questions);
  const f = summarizeFollowUps(v.followUps?.rows ?? []);
  const hits = v.rows.filter((r) => isAnswerable(questions.find((q) => q.id === r.id))).map((r) => r.hit);
  const missed = (v.followUps?.rows ?? []).filter((r) => !r.hit).map((r) => r.id);
  return [
    paint("bold", v.variant.padEnd(15)),
    `hit ${sum(hits)}/${hits.length}`,
    `recall ${pct(s.recall.value)}`,
    `MRR ${s.mrr.value?.toFixed(2) ?? "–"}`,
    `follow-ups ${f.conversations - missed.length}/${f.conversations}${missed.length ? paint("dim", ` (missed ${missed.join(", ")})`) : ""}`,
    paint("dim", `retrieval p50 ${formatMs(s.medianRetrievalMs)}`),
  ].join(paint("dim", " · "));
}

/** The line left behind once one answer is generated and judged. */
export function answerLine(i: number, n: number, variant: string, q: GoldenQuestion, run: AnswerRun, repeats: number) {
  const head = `${progressPrefix(i, n, q.id, 4)}${paint("yellow", variant.padEnd(15))} ${paint("dim", `run ${run.repeat}/${repeats}`)}  `;
  if (run.error) return head + paint("red", `failed: ${run.error.slice(0, 80)}`);
  const parts = [
    `correct ${grade(run.correctness)}`,
    `faithful ${run.faithfulness === null ? paint("dim", "n/a") : paint(run.faithfulness === 1 ? "green" : run.faithfulness >= 0.8 ? "yellow" : "red", run.faithfulness.toFixed(2))}`,
    `checks ${mark(run.checks.pass)}`,
    run.refused ? paint(isAnswerable(q) ? "red" : "green", "declined") : "",
    run.invalidCitations ? paint("red", `${run.invalidCitations} invalid [n]`) : "",
    run.judgeError ? paint("red", "judge failed") : "",
    run.reusedFrom ? paint("dim", `same chunks as ${run.reusedFrom}, answer reused`) : paint("dim", formatMs(run.answerMs ?? 0)),
  ];
  return head + parts.filter(Boolean).join("  ");
}

// ── the report ──────────────────────────────────────────────────────────────────────────────────

const METRIC_LABEL: Record<PairedMetric, string> = {
  hit: "hit@k",
  recall: "recall@k",
  rr: "MRR",
  correct: "correctness",
  faithfulness: "faithfulness",
  checksPass: "checks pass",
  followUpHit: "follow-up hit@k",
  followUpRR: "follow-up MRR",
};

export function printReport(report: FullReport, file?: string) {
  const R = report.results;
  if (!R.length) return;
  const answers = hasAnswers(report);
  /** Results from before the correctness judge have answers but no grades. */
  const judged = R.some((v) => v.rows.some((x) => x.answers?.some((a) => a.correctness !== null)));
  const S = new Map(R.map((v) => [v.variant, summarizeVariant(v, report.questions)]));
  const F = new Map(R.map((v) => [v.variant, summarizeFollowUps(v.followUps?.rows ?? [])]));
  const served = servedVariant(R);
  const s = S.get(served.variant)!;
  const f = F.get(served.variant)!;
  const n = s.answerable;
  const byName = (name: string) => R.find((v) => v.variant === name);
  const paired = (a: VariantResult, b: VariantResult, metric: PairedMetric) => compareOn(a, b, metric, report.questions);
  const verdictOf = (c: NonNullable<ReturnType<typeof paired>>): [string, Style] =>
    c.clear ? (c.meanDiff > 0 ? ["clear gain", "green"] : ["clear loss", "red"]) : c.better || c.worse ? ["within noise", "dim"] : ["no change", "dim"];
  const metricsFor = (change: string): PairedMetric[] => [
    ...(change.startsWith("k") ? (["hit", "recall"] as const) : (["recall", "rr"] as const)),
    ...(answers ? ([...(judged ? (["correct"] as const) : []), "faithfulness", "checksPass"] as const) : []),
    "followUpHit",
  ];

  // ── what we found ──
  heading("What we found", `${n} golden questions, ${s.unanswerable} the docs do not cover, ${f.conversations} conversations${answers ? `, ${report.repeats} answer${report.repeats === 1 ? "" : "s"} per question` : ""}${report.date ? `  ·  ${dated(report.date)}` : ""}`);
  const lines: [string, string][] = [];
  lines.push([
    "Retrieval",
    `${served.variant}${served.variant === "rerank+context" ? " (what /chat uses)" : ""} finds an expected page in its top ${served.options.k} for ${pct(s.hitRate.value)} of the questions and ${pct(s.recall.value)} of all expected pages ${paint("dim", `(95% interval ${pct(s.recall.interval?.[0])}–${pct(s.recall.interval?.[1])})`)}; the first result is an expected page for ${pct(s.hit1)}.`,
  ]);
  if (answers) {
    lines.push([
      "Answers",
      `${judged ? `correct ${pct(s.correctness.value)} ${paint("dim", `(${pct(s.correctness.interval?.[0])}–${pct(s.correctness.interval?.[1])}, judge grade 2 = 100%)`)}, ` : ""}faithful ${pct(s.faithfulness.value)} ${paint("dim", `(${pct(s.faithfulness.interval?.[0])}–${pct(s.faithfulness.interval?.[1])})`)}; ${ratio(s.fullyFaithful)} answers had every claim supported by the sources.`,
    ]);
    const invalid = sum([...S.values()].map((x) => x.invalidCitations));
    const total = sum([...S.values()].map((x) => x.answers));
    lines.push([
      "Citations",
      `${invalid ? paint("red", `${invalid} [n] markers pointed to no source`) : paint("green", "every [n] pointed to a retrieved source")} across ${total} answers. ${served.variant}: cites an expected page in ${ratio(s.citesExpected)} answers, only expected pages in ${ratio(s.citesOnlyExpected)} ${paint("dim", "(the rest also cite pages not labelled, which may still be right)")}.`,
    ]);
    if (s.unanswerable || s.falseRefusals[0]) {
      const [declined, asked] = s.declinedUnanswerable;
      const falseRefusals = `${paint(s.falseRefusals[0] ? "red" : "green", `${s.falseRefusals[0]} of ${s.falseRefusals[1]}`)} answers to answerable questions`;
      lines.push([
        "Refusals",
        `${asked ? `declined ${paint(declined === asked ? "green" : "red", `${declined} of ${asked}`)} answers to questions the docs do not cover, and ${falseRefusals}.` : `declined ${falseRefusals}.`}${s.refusalAgreement[1] ? ` The judge agreed with the code's refusal check on ${ratio(s.refusalAgreement)}.` : ""}`,
      ]);
    }
  }
  for (const c of COMPARISONS) {
    const a = byName(c.from);
    const b = byName(c.to);
    if (!a || !b) continue;
    const parts = metricsFor(c.change).flatMap((m) => {
      const x = paired(a, b, m);
      if (!x) return [];
      const [verdict, style] = verdictOf(x);
      return [`${METRIC_LABEL[m]} ${paint(style, `${points(x.meanDiff)} (${verdict})`)}`];
    });
    if (parts.length) lines.push([c.change, `${c.from} → ${c.to}: ${parts.join(paint("dim", " · "))}`]);
  }
  const kinds = Object.entries(f.byKind);
  if (kinds.length) lines.push(["Follow-ups", `${served.variant}: ${kinds.map(([k, x]) => `${k} ${x.hits}/${x.total}`).join(paint("dim", " · "))}`]);
  const categories = [...new Set(report.questions.filter(isAnswerable).map((q) => q.category))];
  if (categories.length > 1) {
    const qs = questionScores(served, report.questions);
    const of = (c: string, get: (x: (typeof qs)[number]) => number | null) => {
      const v = qs.filter((x) => x.category === c).map(get).filter((x): x is number => x !== null);
      return v.length ? sum(v) / v.length : null;
    };
    lines.push(["By category", categories.map((c) => `${c}: recall ${pct(of(c, (x) => x.recall))}${judged ? `, correct ${pct(of(c, (x) => x.correct))}` : ""}`).join(paint("dim", " · "))]);
  }
  const neverFound = report.questions.filter((q) => isAnswerable(q) && R.every((v) => !v.rows.find((r) => r.id === q.id)?.hit)).map((q) => q.id);
  if (neverFound.length) lines.push(["Never found", `${neverFound.join(", ")} ${paint("dim", "(no expected page in the top k of any variant)")}`]);
  if (judged) {
    const weak = questionScores(served, report.questions).filter((x) => x.answerable && x.correct !== null && x.correct < 0.5).map((x) => x.id);
    if (weak.length) lines.push(["Weak answers", `${weak.join(", ")} ${paint("dim", `(${served.variant}: judged wrong or mostly wrong on average; --answers shows them)`)}`]);
    if (report.repeats > 1) lines.push(["Stability", `the judge's grade changed between repeats on ${s.varied} of ${n + s.unanswerable} questions in ${served.variant}`]);
    const errors = sum([...S.values()].map((x) => x.errors));
    if (errors) lines.push(["Errors", paint("red", `${errors} answers failed and are left out of the scores`)]);
  }
  printLines(lines);

  // ── retrieval ──
  heading("Retrieval", `golden set, ${n} answerable questions  ·  k is the variant's`);
  printTable(
    [{ head: "Variant" }, { head: "k", align: "r" }, { head: "Hit@k", align: "r" }, { head: "Hit@1", align: "r" }, { head: "Recall@k (95%)", align: "r" }, { head: "MRR", align: "r" }, { head: "nDCG@k", align: "r" }, { head: "Retrieval p50", align: "r" }],
    R.map((v): Cell[] => {
      const x = S.get(v.variant)!;
      return [[v.variant, "bold"], String(v.options.k), pct(x.hitRate.value), pct(x.hit1), withCI(x.recall), x.mrr.value?.toFixed(2) ?? "–", x.ndcg?.toFixed(2) ?? "–", formatMs(x.medianRetrievalMs)];
    }),
  );
  printNote("Hit@k: an expected page among the top k chunks. Recall@k: share of the expected pages found. MRR: 1 / rank of the first expected page. nDCG@k: higher when expected pages come first. Retrieval p50: search plus reranking, median.");

  // ── answers ──
  if (answers) {
    heading("Answers", `${report.repeats} per question and variant  ·  ${modelName(report.generator)}, judged by ${modelName(report.judge)}`);
    printTable(
      [
        { head: "Variant" },
        { head: "Correct (95%)", align: "r" },
        { head: "Faithful (95%)", align: "r" },
        { head: "Fully", align: "r" },
        { head: "Checks", align: "r" },
        { head: "Invalid", align: "r" },
        { head: "Cites exp.", align: "r" },
        { head: "Only exp.", align: "r" },
        { head: "Declined", align: "r" },
        { head: "False ref.", align: "r" },
        { head: "Answer p50", align: "r" },
      ],
      R.map((v): Cell[] => {
        const x = S.get(v.variant)!;
        return [
          [v.variant, "bold"],
          withCI(x.correctness),
          withCI(x.faithfulness),
          ratio(x.fullyFaithful),
          [pct(x.checksPass.value), shareStyle(x.checksPass.value)],
          [String(x.invalidCitations), x.invalidCitations ? "red" : "dim"],
          ratio(x.citesExpected),
          ratio(x.citesOnlyExpected),
          [ratio(x.declinedUnanswerable), x.declinedUnanswerable[0] === x.declinedUnanswerable[1] ? "green" : "red"],
          [ratio(x.falseRefusals), x.falseRefusals[0] ? "red" : "dim"],
          x.medianAnswerMs === null ? "–" : formatMs(x.medianAnswerMs),
        ];
      }),
      [
        { label: "judge", from: 1, to: 3, style: "magenta" },
        { label: "checks in code", from: 4, to: 9, style: "cyan" },
      ],
    );
    printNote(
      "Correct: judge grade against the reference key points, averaged over repeats (2 = 100%), answerable questions only. Faithful: share of claims the sources support; Fully: answers with every claim supported (refusals make no claims). Checks: answers passing every check that applies (non-empty, every [n] valid, cites something unless it declines, cites an expected page, declines exactly when the docs do not cover it). Only exp.: every cited page is labelled; not part of Checks. Declined: answers to unanswerable questions that declined. False ref.: answerable questions declined.",
    );

    // ── by category ──
    heading("By category", `${served.variant}`);
    const qs = questionScores(served, report.questions);
    printTable(
      [{ head: "Category" }, { head: "Questions", align: "r" }, { head: "Hit@k", align: "r" }, { head: "Recall@k", align: "r" }, { head: "Correct", align: "r" }, { head: "Faithful", align: "r" }, { head: "Checks", align: "r" }],
      Object.keys(CATEGORY_LABEL)
        .filter((c) => qs.some((x) => x.category === c))
        .map((c): Cell[] => {
          const xs = qs.filter((x) => x.category === c);
          const m = (get: (x: (typeof qs)[number]) => number | null) => {
            const v = xs.map(get).filter((y): y is number => y !== null);
            return v.length ? sum(v) / v.length : null;
          };
          const answerable = c !== "unanswerable";
          return [c, String(xs.length), answerable ? pct(m((x) => x.hit)) : "–", answerable ? pct(m((x) => x.recall)) : "–", pct(m((x) => x.correct)), pct(m((x) => x.faithfulness)), pct(m((x) => x.checksPass))];
        }),
    );
  }

  // ── follow-ups ──
  const kindNames = [...new Set(R.flatMap((v) => v.followUps?.rows.map((r) => r.kind) ?? []))];
  if (kindNames.length) {
    heading("Follow-up conversations", `${f.conversations} conversations: retrieval for the last question`);
    printTable(
      [{ head: "Variant" }, { head: "Hit@k (95%)", align: "r" }, ...kindNames.map((k) => ({ head: k, align: "r" as const })), { head: "MRR", align: "r" }],
      R.map((v): Cell[] => {
        const x = F.get(v.variant)!;
        return [[v.variant, "bold"], withCI(x.hitRate), ...kindNames.map((k) => (x.byKind[k] ? `${x.byKind[k].hits}/${x.byKind[k].total}` : "–")), x.mrr?.toFixed(2) ?? "–"];
      }),
    );
    printNote(kindNames.map((k) => `${k}: ${KIND_LABEL[k] ?? k}`).join(". ") + ".");
  }

  // ── paired comparisons ──
  const pairs = COMPARISONS.filter((c) => byName(c.from) && byName(c.to));
  if (pairs.length) {
    heading("Paired comparisons", "the same questions under two variants  ·  difference in points, 95% bootstrap interval");
    const rows: Cell[][] = [];
    for (const [i, c] of pairs.entries()) {
      if (i) rows.push(SEPARATOR);
      for (const [j, m] of metricsFor(c.change).entries()) {
        const x = paired(byName(c.from)!, byName(c.to)!, m);
        if (!x) continue;
        const [verdict, style] = verdictOf(x);
        rows.push([
          j ? "" : [`${c.change}`, "bold"],
          j ? "" : [`${c.from} → ${c.to}`, "dim"],
          METRIC_LABEL[m],
          [points(x.meanDiff), style],
          `${points(x.interval[0])} … ${points(x.interval[1])}`,
          [String(x.better), x.better ? "green" : "dim"],
          [String(x.worse), x.worse ? "red" : "dim"],
          String(x.same),
          [verdict, style],
        ]);
      }
    }
    printTable(
      [{ head: "Change" }, { head: "Variants" }, { head: "Metric" }, { head: "Mean diff", align: "r" }, { head: "95% interval", align: "r" }, { head: "Better", align: "r" }, { head: "Worse", align: "r" }, { head: "Same", align: "r" }, { head: "Verdict" }],
      rows,
    );
    printNote("Per question: the score in the second variant minus the first (answers: averaged over repeats). Clear: the interval excludes 0. Different k changes what recall@k measures, so for k compare hit@k and the answer metrics.");
  }

  // ── per question ──
  heading("Per question", judged ? "retrieval · answer  ·  ● all / correct  ◐ some / partly  ○ none / wrong" : "retrieval  ·  ● all expected pages  ◐ some  ○ none");
  const scored = new Map(R.map((v) => [v.variant, new Map(questionScores(v, report.questions).map((x) => [x.id, x]))]));
  printTable(
    [{ head: "Question" }, { head: "Category" }, ...R.map((v) => ({ head: v.variant })), { head: "" }],
    report.questions.map((q): Cell[] => [
      q.id,
      [q.category, "dim"],
      ...R.map((v) => {
        const x = scored.get(v.variant)!.get(q.id);
        if (!x) return "";
        const retrieval = isAnswerable(q) ? dot(x.recall) : paint("dim", "·");
        return judged ? `${retrieval} ${dot(x.correct)}` : retrieval;
      }),
      [q.question.length > 56 ? q.question.slice(0, 55) + "…" : q.question, "dim"],
    ]),
  );
  printNote(`Retrieval: share of expected pages in the top k (· for a question the docs do not cover).${judged ? " Answer: the judge's grade averaged over repeats; for an unanswerable question, ● means it declined." : ""}`);

  // ── cost and latency ──
  heading("Cost and latency", served.variant);
  const cost: [string, string][] = [
    ["Retrieval", `median ${formatMs(s.medianRetrievalMs)} per question ${paint("dim", `(${R.map((v) => `${v.variant} ${formatMs(S.get(v.variant)!.medianRetrievalMs)}`).join(", ")})`)}`],
  ];
  if (answers) cost.push(...costPer100(report, served, s));
  printLines(cost);
  footer([file && shortPath(file), report.hostedSpendUSD !== undefined && `hosted spend $${report.hostedSpendUSD.toFixed(4)}`, answers && "--answers shows every answer with its citations"]);
}

/**
 * Cost per 100 questions for one variant: the measured generator cost, and, when the run was local
 * (so $0) and token counts were recorded, what the same tokens would cost on the hosted model.
 */
function costPer100(report: FullReport, v: VariantResult, s: VariantSummary): [string, string][] {
  const answers = v.rows.flatMap((r) => r.answers ?? []).filter((a) => !a.error);
  // A variant whose answers were all reused (rerank+context on single questions) costs what the
  // variant it reused them from paid, so those answers stand in for its own.
  const generated = answers.filter((a) => !a.reusedFrom);
  const own = generated.length ? generated : answers;
  const n = answers.length;
  if (!n) return [];
  const per100 = (x: number) => (x / Math.max(own.length, 1)) * 100;
  const out: [string, string][] = [];
  const local = report.generator.startsWith("local:");
  const generator = sum(own.map((a) => a.answerCostUSD ?? 0));
  let text = local && !generator ? `$0 ${paint("dim", `generator runs locally (${modelName(report.generator)})`)}` : `${formatUSD(per100(generator))} ${paint("dim", `generator (${modelName(report.generator)}), measured`)}`;
  const tokensIn = sum(own.map((a) => a.answerTokensIn ?? 0));
  const tokensOut = sum(own.map((a) => a.answerTokensOut ?? 0));
  if (local && tokensIn) {
    const model = env.HOSTED_MODEL;
    const price = PRICES[model];
    if (price) text += `  ·  ≈ ${formatUSD(per100((tokensIn * price.input + tokensOut * price.output) / 1_000_000))} ${paint("dim", `at ${model} prices for the same ${Math.round(per100(tokensIn)).toLocaleString("en")} in / ${Math.round(per100(tokensOut)).toLocaleString("en")} out tokens`)}`;
  } else if (local) text += paint("dim", "  ·  no token counts in this file; a new run records them for a hosted estimate");
  out.push(["Per 100 q", text]);
  const calls = 1 + (v.options.rewrite ? 1 : 0);
  out.push(["LLM calls", `${calls} per question${paint("dim", calls > 1 ? " (rewrite + answer)" : " (the answer; search and reranking run without a model call; POST /chat adds one answer check)")}`]);
  if (s.medianAnswerMs !== null) out.push(["Answer time", `median ${formatMs(s.medianAnswerMs)} ${paint("dim", "(generation only)")}`]);
  const judge = sum(own.map((a) => a.judgeCostUSD ?? 0));
  if (judge) out.push(["Judge", `${formatUSD(per100(judge))} per 100 answers ${paint("dim", "(evaluation only, not part of serving)")}`]);
  return out;
}

// ── every answer ────────────────────────────────────────────────────────────────────────────────

export function printAnswers(report: FullReport) {
  if (!hasAnswers(report)) {
    console.log(paint("dim", "\n  No answers in this result (it was a --no-answers run)."));
    return;
  }
  heading("Every answer", "with the pages it cited  ·  ✓ an expected page  ·  answers reused between variants are shown once");
  const width = textWidth() - 8;
  for (const q of report.questions) {
    console.log();
    console.log(`  ${paint("bold", q.id)} ${paint("dim", `(${q.category})`)}  ${q.question}`);
    console.log(paint("dim", `      expected: ${isAnswerable(q) ? q.expectedSources.map(page).join(", ") : "none, should decline"}`));
    if (q.reference) wrapText(`reference: ${q.reference}`, "", Infinity, width).forEach((l) => console.log(paint("dim", `      ${l}`)));
    for (const v of report.results) {
      const row = v.rows.find((r) => r.id === q.id);
      for (const a of row?.answers ?? []) {
        const label = `${v.variant}${report.repeats > 1 ? ` run ${a.repeat}` : ""}`;
        if (a.reusedFrom) {
          console.log(`    ${paint("yellow", label)}  ${paint("dim", `same chunks and answer as ${a.reusedFrom}`)}`);
          continue;
        }
        if (a.error) {
          console.log(`    ${paint("yellow", label)}  ${paint("red", `failed: ${a.error}`)}`);
          continue;
        }
        const scores = [
          `correct ${grade(a.correctness)}`,
          `faithful ${a.faithfulness === null ? "n/a" : a.faithfulness.toFixed(2)}`,
          `checks ${mark(a.checks.pass)}`,
          a.refused ? "declined" : "",
          a.invalidCitations ? paint("red", `${a.invalidCitations} invalid [n]`) : "",
        ].filter(Boolean);
        console.log(`    ${paint("yellow", label)}  ${scores.join("  ")}`);
        wrapText(a.answer.trim() || "(empty)", "", Infinity, width).forEach((l) => console.log(`      ${l}`));
        const cited = a.cited.map((d) => (q.expectedSources.includes(d) ? paint("green", `✓ ${page(d)}`) : page(d))).join(paint("dim", ", "));
        console.log(paint("dim", `      cited: `) + (cited || paint("dim", "nothing")));
        for (const u of a.unsupported) wrapText(`unsupported: ${u}`, "", Infinity, width).forEach((l) => console.log(paint("red", `      ${l}`)));
        if (a.correctnessReason) wrapText(`judge: ${a.correctnessReason}`, "", Infinity, width).forEach((l) => console.log(paint("dim", `      ${l}`)));
      }
    }
  }
  console.log();
}

// ── label check ─────────────────────────────────────────────────────────────────────────────────

/**
 * The judge's verdicts on retrieved pages that were not labelled as expected, set against the
 * labels as they are now: pages since added to a question's labels, and those left as misses.
 */
export function printLabelCheck(check: LabelCheck, report: Pick<FullReport, "questions" | "followUpQuestions">, file?: string) {
  const relevant = check.verdicts.filter((v) => v.verdict === "relevant");
  const partly = check.verdicts.filter((v) => v.verdict === "partly");
  const expectedOf = (id: string) => [...report.questions, ...report.followUpQuestions].find((q) => q.id === id)?.expectedSources ?? [];
  const added = relevant.filter((v) => expectedOf(v.question).includes(v.doc));
  const pending = relevant.filter((v) => !expectedOf(v.question).includes(v.doc));
  heading("Label check", `${modelName(check.judge)} looked at ${check.checked} retrieved pages that were not labelled as expected${check.date ? `  ·  ${dated(check.date)}` : ""}`);
  printNote(
    `It judged ${relevant.length} as answering the question and ${partly.length} as partly relevant${check.failed ? ` (${check.failed} pages could not be checked: ${check.failedReason ?? "the judge call failed after retries"})` : ""}. ` +
      `${added.length} of those are now labelled as expected; ${pending.length} are not (yet). ` +
      `To change a label, edit the question's expectedSources in evals/datasets/rag-golden.json or rag-followups.json.`,
  );
  for (const [label, style, list] of [["added", "green", added], ["review", "yellow", pending]] as const) {
    for (const v of list) {
      console.log(`  ${paint(style, label.padEnd(6))} ${paint("bold", v.question.padEnd(4))} ${page(v.doc)}`);
      wrapText(v.reason, "", Infinity, textWidth() - 14).forEach((l) => console.log(paint("dim", `              ${l}`)));
    }
  }
  footer([check.hostedSpendUSD !== undefined && `hosted spend $${check.hostedSpendUSD.toFixed(4)}`, file && shortPath(file)]);
}
