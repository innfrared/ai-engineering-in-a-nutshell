import { env } from "../../src/config/env.ts";
import { PRICES } from "../../src/llm/pricing.ts";
import { formatMs, formatUSD, mark, paint, printHeader, printSection, printSummary, printTable, progressPrefix, shortPath, sum, type Cell, type Style } from "../terminal.ts";

/** Terminal output for the RAG eval: progress lines while it runs, then the variant tables and summary. */

export interface RagRow {
  id: string;
  hit: number;
  recall: number;
  rr: number;
  retrievalMs: number;
  queries?: string[];
  retrieved?: string[];
  faithfulness?: number | null;
  unsupported?: string[];
  citedExpected?: number;
  invalidCitations?: number;
  answer?: string;
  answerCostUSD?: number;
  answerTokensIn?: number;
  answerTokensOut?: number;
  answerMs?: number;
  judgeCostUSD?: number;
}

export interface RagSummary {
  hitRate: number | null;
  recall: number | null;
  mrr: number | null;
  medianRetrievalMs: number;
  faithfulness?: number | null;
  fullyFaithful?: number;
  citedExpected?: number | null;
  invalidCitations?: number;
  answerCostUSD?: number;
  answerTokensIn?: number;
  answerTokensOut?: number;
  medianAnswerMs?: number;
  judgeCostUSD?: number;
}

export interface FollowUpRow {
  id: string;
  kind: string;
  hit: number;
  rr: number;
}

export interface FollowUpSummary {
  hitRate: number | null;
  followUpHitRate: number | null;
  topicSwitchHitRate: number | null;
  mrr: number | null;
}

export interface VariantResult {
  variant: string;
  options: { k: number; mode: string; candidates?: number };
  summary: RagSummary;
  rows: RagRow[];
  followUps?: { summary: FollowUpSummary; rows: FollowUpRow[] };
}

export interface RagReport {
  date?: string;
  corpus: string;
  collection: string;
  backend?: string;
  generator: string;
  judge: string;
  results: VariantResult[];
}

const score = (x: number | null | undefined) => (x === null || x === undefined ? "–" : x.toFixed(2));
const modelName = (described: string) => described.replace(/^\w+:/, "");

/** A score with its change from the previous variant, green when it improved and red when it got worse. */
function withDelta(value: number | null | undefined, previous: number | null | undefined): Cell {
  if (value === null || value === undefined) return "–";
  if (previous === null || previous === undefined) return value.toFixed(2);
  const delta = value - previous;
  if (Math.abs(delta) < 0.005) return value.toFixed(2);
  return [`${value.toFixed(2)} (${delta > 0 ? "+" : ""}${delta.toFixed(2)})`, delta > 0 ? "green" : "red"];
}

export function printRagHeader(report: Omit<RagReport, "results">, names: string[], k: number, counts: { questions: number; followUps: number; answers: boolean }) {
  printHeader("RAG evaluation", `${counts.questions} golden questions${counts.followUps ? ` + ${counts.followUps} follow-up conversations` : ""}`, [
    ["corpus", "blue", report.corpus.split(",")[0]!],
    ["index", "blue", `${report.collection} on ${report.backend ?? "pgvector"}, top ${k}`],
    ["generator", "green", counts.answers ? modelName(report.generator) : paint("dim", "none (--no-answers: retrieval only)")],
    ["judge", "magenta", counts.answers ? `${modelName(report.judge)}${paint("dim", "  claim-level faithfulness to the retrieved sources")}` : paint("dim", "none")],
    ["variants", "yellow", names.map((n, i) => (i ? paint("dim", " → ") : "") + n).join("")],
  ]);
}

/** The line left behind once a golden question is done. */
export function printQuestionRow(i: number, n: number, row: RagRow) {
  const parts = [`hit ${mark(row.hit === 1)}`, `recall ${score(row.recall)}`, `RR ${score(row.rr)}`];
  if (row.answer !== undefined) {
    const f = row.faithfulness;
    const style: Style = f === null || f === undefined ? "dim" : f === 1 ? "green" : f >= 0.8 ? "yellow" : "red";
    parts.push(`faithful ${paint(style, score(f))}`, `cites expected ${mark(row.citedExpected === 1)}`);
    if (row.invalidCitations) parts.push(paint("red", `${row.invalidCitations} invalid citation${row.invalidCitations === 1 ? "" : "s"}`));
  }
  parts.push(paint("dim", `retrieval ${formatMs(row.retrievalMs)}`));
  console.log(`${progressPrefix(i, n, row.id, 6)}${parts.join("   ")}`);
}

export function printReport(report: RagReport, file?: string) {
  const { results } = report;
  if (!results.length) return;
  const answers = results.some((r) => r.summary.faithfulness !== undefined);
  const n = results[0]!.rows.length;

  printSection("Golden set", `${n} questions, k = ${results[0]!.options.k}, change from the previous variant in brackets`);
  const columns = [
    { head: "Variant" },
    { head: "Hit@k", align: "r" as const },
    { head: "Recall@k", align: "r" as const },
    { head: "MRR", align: "r" as const },
    ...(answers
      ? [
          { head: "Faithful", align: "r" as const },
          { head: "Fully", align: "r" as const },
          { head: "Cites exp.", align: "r" as const },
          { head: "Invalid", align: "r" as const },
        ]
      : []),
    { head: "Retrieval p50", align: "r" as const },
  ];
  printTable(
    columns,
    results.map((r, i): Cell[] => {
      const s = r.summary;
      const p = i ? results[i - 1]!.summary : undefined;
      return [
        [r.variant, "bold"],
        withDelta(s.hitRate, p?.hitRate),
        withDelta(s.recall, p?.recall),
        withDelta(s.mrr, p?.mrr),
        ...(answers
          ? [
              withDelta(s.faithfulness, p?.faithfulness),
              s.fullyFaithful === undefined ? "–" : `${s.fullyFaithful}/${r.rows.length}`,
              withDelta(s.citedExpected, p?.citedExpected),
              s.invalidCitations === undefined ? "–" : ([String(s.invalidCitations), s.invalidCitations ? "red" : "reset"] as Cell),
            ]
          : []),
        formatMs(s.medianRetrievalMs),
      ];
    }),
    answers ? [{ label: "retrieval", from: 1, to: 3, style: "blue" }, { label: "answers", from: 4, to: 7, style: "green" }] : [],
  );

  const withFollowUps = results.filter((r) => r.followUps?.rows.length);
  if (withFollowUps.length) {
    const count = withFollowUps[0]!.followUps!.rows.length;
    const kinds = (kind: string) => withFollowUps[0]!.followUps!.rows.filter((r) => r.kind === kind).length;
    printSection("Follow-up conversations", `${count} two-turn conversations: retrieval for the second question`);
    printTable(
      [{ head: "Variant" }, { head: "Hit@k", align: "r" }, { head: `Follow-up (${kinds("follow-up")})`, align: "r" }, { head: `Topic switch (${kinds("topic-switch")})`, align: "r" }, { head: "MRR", align: "r" }],
      withFollowUps.map((r, i): Cell[] => {
        const f = r.followUps!.summary;
        const p = i ? withFollowUps[i - 1]!.followUps!.summary : undefined;
        return [[r.variant, "bold"], withDelta(f.hitRate, p?.hitRate), withDelta(f.followUpHitRate, p?.followUpHitRate), withDelta(f.topicSwitchHitRate, p?.topicSwitchHitRate), withDelta(f.mrr, p?.mrr)];
      }),
    );
  }

  const first = results[0]!;
  const last = results.at(-1)!;
  const change = (label: string, a: number | null | undefined, b: number | null | undefined) =>
    results.length > 1 && a !== b ? `${label} ${score(a)} → ${paint("bold", score(b))}` : `${label} ${score(b)}`;
  const lines: [string, string][] = [];
  if (results.length > 1) lines.push(["Compared", `${paint("bold", first.variant)} → ${paint("bold", last.variant)}`]);
  lines.push(["Retrieval", [change("hit rate", first.summary.hitRate, last.summary.hitRate), change("recall", first.summary.recall, last.summary.recall), change("MRR", first.summary.mrr, last.summary.mrr)].join(" · ")]);
  if (answers) {
    lines.push([
      "Answers",
      [change("faithfulness", first.summary.faithfulness, last.summary.faithfulness), `fully faithful ${first.summary.fullyFaithful ?? "–"}/${first.rows.length} → ${paint("bold", `${last.summary.fullyFaithful ?? "–"}/${last.rows.length}`)}`].join(" · "),
    ]);
  }
  if (first.followUps && last.followUps) lines.push(["Follow-ups", change("hit rate", first.followUps.summary.hitRate, last.followUps.summary.hitRate)]);
  lines.push(["Latency", `median retrieval ${formatMs(first.summary.medianRetrievalMs)}${results.length > 1 ? ` → ${formatMs(last.summary.medianRetrievalMs)}` : ""}${last.summary.medianAnswerMs ? `, median answer ${formatMs(last.summary.medianAnswerMs)}` : ""}`]);
  const missed = last.rows.filter((r) => r.recall < 1).map((r) => (r.hit ? r.id : paint("red", r.id)));
  if (missed.length) lines.push(["Misses", `${missed.join(", ")} ${paint("dim", `find fewer than all expected sources in ${last.variant}${last.rows.some((r) => !r.hit) ? " (red: none found)" : ""}`)}`]);
  if (answers) lines.push(...costPer100(report, last));
  if (file) lines.push(["Saved", paint("dim", shortPath(file))]);
  printSummary(lines);
}

/**
 * Cost per 100 questions for the last variant: the measured generator cost, and, when the run was
 * local (so $0) and token counts were recorded, what the same tokens would cost on the hosted model.
 */
function costPer100(report: RagReport, v: VariantResult): [string, string][] {
  const n = v.rows.length;
  const per100 = (x: number) => (x / n) * 100;
  const out: [string, string][] = [];
  const generator = per100(v.summary.answerCostUSD ?? sum(v.rows.map((r) => r.answerCostUSD ?? 0)));
  const local = report.generator.startsWith("local:");
  let text = local && !generator ? `$0 ${paint("dim", `generator runs locally (${modelName(report.generator)})`)}` : `${formatUSD(generator)} ${paint("dim", `generator (${modelName(report.generator)}), measured`)}`;
  const tokensIn = sum(v.rows.map((r) => r.answerTokensIn ?? 0));
  const tokensOut = sum(v.rows.map((r) => r.answerTokensOut ?? 0));
  if (local && tokensIn) {
    const model = env.HOSTED_MODEL;
    const price = PRICES[model];
    if (price) text += `  ·  ≈ ${formatUSD(per100((tokensIn * price.input + tokensOut * price.output) / 1_000_000))} ${paint("dim", `at ${model} prices for the same ${Math.round(per100(tokensIn)).toLocaleString("en")} in / ${Math.round(per100(tokensOut)).toLocaleString("en")} out tokens`)}`;
  } else if (local) text += paint("dim", "  ·  no token counts in this file; a new run records them for a hosted estimate");
  out.push(["Per 100 q", text]);
  // One answer call per question; retrieval adds none, except the earlier query-rewriting variant (one more).
  const calls = 1 + ((v.options as { rewrite?: boolean }).rewrite ? 1 : 0);
  out.push(["LLM calls", `${calls * 100} per 100 questions${paint("dim", `  (${calls} per question${calls > 1 ? ": rewrite + answer" : ": the answer; search and reranking run without a model call"})`)}`]);
  const judge = sum(v.rows.map((r) => r.judgeCostUSD ?? 0));
  if (judge) out.push(["", paint("dim", `judge ${formatUSD(per100(judge))} per 100 (evaluation only, not part of serving)`)]);
  return out;
}
