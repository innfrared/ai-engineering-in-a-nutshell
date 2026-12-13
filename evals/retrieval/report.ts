import type { IngestReport } from "../../src/retrieval/ingest.ts";
import { median } from "../shared.ts";
import { formatMs, paint, printHeader, printTable, SEPARATOR, shortPath, sum, textWidth, wrapText, type Cell, type Style } from "../terminal.ts";
import { CHUNKINGS } from "./chunkings.ts";
import { mean, pairedComparison } from "./metrics.ts";

/**
 * Terminal output for the retrieval evals: ingestion, retrieval quality and backend performance.
 * Each report opens with what was found, in sentences derived from the numbers, then the evidence.
 */

// ── shared ──────────────────────────────────────────────────────────────────────────────────────

export const BACKEND_STYLE: Record<string, Style> = { pgvector: "blue", qdrant: "magenta" };
export const MODE_LABEL: Record<string, string> = { vector: "vector", keyword: "keyword", hybrid: "hybrid" };
const backendCell = (name: string): Cell => [name, BACKEND_STYLE[name] ?? "reset"];
/** "512 tokens" for a known collection, else the collection name. */
export const chunkLabel = (collection: string) => {
  const c = CHUNKINGS.find((x) => x.collection === collection);
  return c ? `${c.maxTokens} tokens` : collection;
};
const pct = (x: number) => `${Math.round(x * 100)}%`;
const points = (x: number) => `${x >= 0 ? "+" : ""}${Math.round(x * 100)} points`;
const dbMs = (ms: number) => `${ms.toFixed(1)} ms`;
const formatMB = (bytes?: number) => (bytes === undefined ? "–" : `${(bytes / 1e6).toFixed(1)} MB`);
const dated = (date?: string) => (date ? `${date.slice(0, 16).replace("T", " ")} UTC` : "");
const printNote = (text: string) => wrapText(text, "  ", Infinity, textWidth()).forEach((l) => console.log(paint("dim", l)));
const heading = (title: string, detail = "") => {
  console.log();
  console.log(paint("bold", title) + (detail ? paint("dim", `  ·  ${detail}`) : ""));
};
/** Label/value lines, the value wrapped so continuation lines stay under it. */
function printLines(lines: [string, string][]) {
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

// ── ingestion ───────────────────────────────────────────────────────────────────────────────────

export function printIngestReport(reports: IngestReport[], file?: string) {
  const backends = [...new Set(reports.flatMap((r) => Object.keys(r.stores)))];
  heading("What we found", `${reports[0]?.documents ?? 0} documents, embedded with ${reports[0]?.embeddingModel ?? "?"}`);
  const smallest = reports[0];
  const largest = reports.at(-1);
  printLines([
    ["Chunks", reports.map((r) => `${chunkLabel(r.collection)} → ${r.chunks.toLocaleString("en-US")} chunks`).join(paint("dim", " · ")) + (smallest && largest ? paint("dim", ` (smaller chunks, ${(smallest.chunks / largest.chunks).toFixed(1)}× as many)`) : "")],
    ["Embedding", `${formatMs(sum(reports.map((r) => r.embedded.ms)))} for ${sum(reports.map((r) => r.embedded.tokens)).toLocaleString("en-US")} tokens, $${sum(reports.map((r) => r.embedded.costUSD)).toFixed(4)}  ${paint("dim", "(by far the slowest step)")}`],
    ...backends.map((b): [string, string] => [
      b,
      `write ${formatMs(sum(reports.map((r) => r.stores[b]?.writeMs ?? 0)))} · build indexes ${formatMs(sum(reports.map((r) => r.stores[b]?.indexMs ?? 0)))} · ${formatMB(sum(reports.map((r) => r.stores[b]?.bytes ?? 0)))} on disk, all sizes`,
    ]),
  ]);
  heading("Per chunk size");
  printTable(
    [
      { head: "Chunk size (overlap)" },
      { head: "Chunks", align: "r" },
      { head: "Avg tokens", align: "r" },
      { head: "Embedding", align: "r" },
      ...backends.flatMap(() => [
        { head: "Write", align: "r" as const },
        { head: "Indexes", align: "r" as const },
        { head: "Disk", align: "r" as const },
      ]),
    ],
    reports.map((r) => {
      const c = CHUNKINGS.find((x) => x.collection === r.collection);
      return [
        c ? `${c.maxTokens} (${c.overlapTokens})` : r.collection,
        r.chunks.toLocaleString("en-US"),
        String(r.chunkTokens.mean),
        formatMs(r.embedded.ms),
        ...backends.flatMap((b) => {
          const s = r.stores[b];
          return s ? [formatMs(s.writeMs), formatMs(s.indexMs), formatMB(s.bytes)] : ["–", "–", "–"];
        }),
      ];
    }),
    backends.map((b, i) => ({ label: b, from: 4 + i * 3, to: 6 + i * 3, style: BACKEND_STYLE[b] })),
  );
  printNote("Overlap: tokens repeated from the end of one chunk at the start of the next. Indexes: building the vector index (HNSW) and the keyword index after the load.");
  footer([file && shortPath(file)]);
}

// ── retrieval quality ───────────────────────────────────────────────────────────────────────────

export interface QueryResult {
  id: string;
  recall1: number;
  recall5: number;
  recall10: number;
  ndcg10: number;
  rr: number;
  distinct5: number;
  tokens5: number;
  top: string[];
}
export interface QualitySummary {
  recall1: number;
  recall5: number;
  recall5Interval: [number, number];
  recall10: number;
  ndcg10: number;
  mrr: number;
  distinct5: number;
  tokens5: number;
  unstableQueries: number;
}
export interface QualityRun {
  collection: string;
  backend: string;
  mode: string;
  distinct: boolean;
  summary: QualitySummary;
  perQuery: QueryResult[];
}
export interface QualityQuery {
  id: string;
  query: string;
  kind: string;
  relevant: string[];
}
export interface QualityResult {
  date?: string;
  corpus: string;
  embeddingModel: string;
  repeats: number;
  queries: QualityQuery[];
  chunkings: { collection: string; maxTokens: number; overlapTokens: number }[];
  runs: QualityRun[];
}
export interface LabelCheck {
  date?: string;
  judge: string;
  checked: number;
  /** Pages the judge could not be asked about (network errors after retries). */
  failed?: number;
  failedReason?: string;
  verdicts: { query: string; doc: string; verdict: "relevant" | "partly"; reason: string }[];
  hostedSpendUSD?: number;
}

const KIND_LABEL: Record<string, string> = {
  paraphrase: "worded differently from the docs",
  identifier: "exact API names or terms",
  concept: "questions whose answer spans pages",
};

/** The setup /search uses by default, which every other setup is compared against. */
const DEFAULT = { collection: "react_512", backend: "pgvector", mode: "hybrid", distinct: false };

export function printQualityHeader(r: Pick<QualityResult, "corpus" | "embeddingModel" | "repeats" | "queries" | "chunkings">) {
  const count = (kind: string) => r.queries.filter((q) => q.kind === kind).length;
  printHeader("Retrieval quality", "do the right pages come back for a question?", [
    ["corpus", "dim", r.corpus],
    ["questions", "bold", `${r.queries.length}: ${Object.keys(KIND_LABEL).filter(count).map((k) => `${count(k)} ${k} (${KIND_LABEL[k]})`).join(" · ")}`],
    ["modes", "bold", `vector: similar meaning (${r.embeddingModel} embeddings) · keyword: matching words (Postgres full text, Qdrant BM25) · hybrid: both, merged by rank`],
    ["results", "bold", "chunks: the top 10 chunks as returned · one per page: the best chunk of each page, so 10 different pages"],
    ["chunk sizes", "bold", r.chunkings.map((c) => `${c.maxTokens} tokens`).join(" · ")],
    ["repeats", "dim", `${r.repeats} per setup, because Qdrant orders tied scores differently from run to run`],
  ]);
}

/** The test data: every question with its kind and the pages that answer it. */
export function printQueries(r: Pick<QualityResult, "queries">) {
  heading("The questions", "with the pages labelled as answering them");
  for (const q of r.queries) {
    console.log(`  ${paint("bold", q.id)} ${paint("dim", `(${q.kind})`)}  ${q.query}`);
    console.log(paint("dim", `      correct: ${q.relevant.map(page).join(", ")}`));
  }
}

export function printQualityReport(q: QualityResult, file?: string) {
  const find = (collection: string, backend: string, mode: string, distinct: boolean) => q.runs.find((r) => r.collection === collection && r.backend === backend && r.mode === mode && r.distinct === distinct);
  const label = (r: QualityRun) => `${chunkLabel(r.collection)} · ${r.backend} · ${r.mode}${r.distinct ? " · one per page" : ""}`;
  const r5 = (r: QualityRun) => r.perQuery.map((p) => p.recall5);
  const compare = (a?: QualityRun, b?: QualityRun) => {
    if (!a || !b) return "";
    const c = pairedComparison(r5(a), r5(b));
    const verdict = c.clear ? paint(c.meanDiff > 0 ? "green" : "red", c.meanDiff > 0 ? "a clear gain" : "a clear loss") : paint("dim", "within noise");
    return `${points(c.meanDiff)}, better on ${c.better} and worse on ${c.worse} of ${q.queries.length} questions: ${verdict}`;
  };

  heading("What we found", `${q.queries.length} questions${q.date ? `  ·  ${dated(q.date)}` : ""}`);
  const lines: [string, string][] = [];
  const best = [...q.runs].sort((a, b) => b.summary.recall5 - a.summary.recall5 || b.summary.ndcg10 - a.summary.ndcg10)[0]!;
  const [lo, hi] = best.summary.recall5Interval;
  lines.push(["Best setup", `${label(best)}: finds ${pct(best.summary.recall5)} of the correct pages in its top 5 ${paint("dim", `(95% interval ${pct(lo)}–${pct(hi)})`)}`]);
  const base = find(DEFAULT.collection, DEFAULT.backend, DEFAULT.mode, DEFAULT.distinct);
  if (base) lines.push(["Default", `${label(base)} (what /search uses): ${pct(base.summary.recall5)}`]);

  for (const backend of ["pgvector", "qdrant"]) {
    const v = find(DEFAULT.collection, backend, "vector", false);
    const k = find(DEFAULT.collection, backend, "keyword", false);
    const h = find(DEFAULT.collection, backend, "hybrid", false);
    if (!v || !h) continue;
    lines.push([`Mode (${backend})`, `vector ${pct(v.summary.recall5)} · keyword ${k ? pct(k.summary.recall5) : "–"} · hybrid ${pct(h.summary.recall5)}. Hybrid vs vector: ${compare(v, h)}`]);
  }
  const chunks = base;
  const onePer = find(DEFAULT.collection, DEFAULT.backend, DEFAULT.mode, true);
  if (chunks && onePer) {
    lines.push(["One per page", `different pages in the top 5: ${chunks.summary.distinct5.toFixed(1)} → ${onePer.summary.distinct5.toFixed(1)}. Correct pages found: ${pct(chunks.summary.recall5)} → ${pct(onePer.summary.recall5)}, ${compare(chunks, onePer)}`]);
  }
  const sizes = q.chunkings.map((c) => find(c.collection, DEFAULT.backend, DEFAULT.mode, true)).filter((r): r is QualityRun => Boolean(r));
  if (sizes.length > 1) {
    lines.push(["Chunk size", `${sizes.map((r) => `${chunkLabel(r.collection)}: ${pct(r.summary.recall5)} for ${Math.round(r.summary.tokens5).toLocaleString("en-US")} tokens`).join(paint("dim", " · "))} ${paint("dim", `(${DEFAULT.backend} hybrid, one per page; tokens: the text of the top 5, what a RAG step would send)`)}`]);
  }
  const pg = find(DEFAULT.collection, "pgvector", "hybrid", false);
  const qd = find(DEFAULT.collection, "qdrant", "hybrid", false);
  if (pg && qd) lines.push(["Backends", `hybrid at ${chunkLabel(DEFAULT.collection)}: pgvector ${pct(pg.summary.recall5)} vs qdrant ${pct(qd.summary.recall5)}, qdrant ${compare(pg, qd)}. ${paint("dim", "The keyword side differs (Postgres ts_rank_cd vs BM25), so this compares the keyword algorithm as much as the database.")}`]);

  // By kind: where vector and keyword search each do better.
  const kinds = [...new Set(q.queries.map((x) => x.kind))];
  const kindShare = (r: QualityRun | undefined, kind: string) => {
    if (!r) return null;
    const ids = new Set(q.queries.filter((x) => x.kind === kind).map((x) => x.id));
    return mean(r.perQuery.filter((p) => ids.has(p.id)).map((p) => p.recall5));
  };
  const v = find(DEFAULT.collection, DEFAULT.backend, "vector", false);
  const k = find(DEFAULT.collection, DEFAULT.backend, "keyword", false);
  if (v && k && base) lines.push(["By kind", kinds.map((kind) => `${kind}: vector ${pct(kindShare(v, kind)!)}, keyword ${pct(kindShare(k, kind)!)}, hybrid ${pct(kindShare(base, kind)!)}`).join(paint("dim", " · ")) + paint("dim", ` (${DEFAULT.backend}, ${chunkLabel(DEFAULT.collection)})`)]);

  const neverFound = q.queries.filter((x) => q.runs.every((r) => (r.perQuery.find((p) => p.id === x.id)?.recall10 ?? 0) === 0)).map((x) => x.id);
  if (neverFound.length) lines.push(["Never found", `${neverFound.join(", ")} ${paint("dim", "(no correct page in the top 10 of any setup)")}`]);
  const unstable = q.runs.filter((r) => r.summary.unstableQueries > 0);
  if (unstable.length) lines.push(["Unstable", `${unstable.map((r) => `${label(r)} (${r.summary.unstableQueries})`).join(", ")} ${paint("dim", `changed their results between ${q.repeats} identical runs`)}`]);
  printLines(lines);

  // ── every setup ──
  heading("Every setup", "share of correct pages found, and what it costs");
  const rows: Cell[][] = [];
  const bestRecall = Math.max(...q.runs.map((r) => r.summary.recall5));
  for (const [ci, c] of q.chunkings.entries()) {
    if (ci) rows.push(SEPARATOR);
    for (const backend of ["pgvector", "qdrant"]) {
      for (const mode of ["vector", "keyword", "hybrid"]) {
        const a = find(c.collection, backend, mode, false);
        const b = find(c.collection, backend, mode, true);
        if (!a) continue;
        const cell = (r?: QualityRun): Cell => (r ? [pct(r.summary.recall5), r.summary.recall5 === bestRecall ? "green" : "reset"] : "–");
        rows.push([
          chunkLabel(c.collection),
          backendCell(backend),
          mode,
          cell(a),
          pct(a.summary.ndcg10),
          a.summary.distinct5.toFixed(1),
          Math.round(a.summary.tokens5).toLocaleString("en-US"),
          cell(b),
          b ? pct(b.summary.ndcg10) : "–",
          b ? Math.round(b.summary.tokens5).toLocaleString("en-US") : "–",
          b ? pct(b.summary.recall10) : "–",
        ]);
      }
    }
  }
  printTable(
    [
      { head: "Chunks" },
      { head: "Backend" },
      { head: "Mode" },
      { head: "Top 5", align: "r" },
      { head: "Ranking", align: "r" },
      { head: "Pages", align: "r" },
      { head: "Tokens", align: "r" },
      { head: "Top 5", align: "r" },
      { head: "Ranking", align: "r" },
      { head: "Tokens", align: "r" },
      { head: "Top 10", align: "r" },
    ],
    rows,
    [
      { label: "chunks as returned", from: 3, to: 6 },
      { label: "one per page", from: 7, to: 10, style: "green" },
    ],
  );
  printNote(
    "Top 5 / Top 10: share of the correct pages found in the first 5 or 10 results. Ranking: nDCG@10, higher when correct pages come first (100% = all of them at the top). Pages: different pages among the top 5 chunks. Tokens: text in the top 5, what a RAG step would send. Best in green.",
  );

  // ── per question ──
  if (base) {
    heading("Per question", `${chunkLabel(DEFAULT.collection)}, ${DEFAULT.backend}  ·  ● all correct pages in the top 5  ◐ some  ○ none`);
    const setups = [find(DEFAULT.collection, DEFAULT.backend, "vector", false), find(DEFAULT.collection, DEFAULT.backend, "keyword", false), base, onePer].filter((r): r is QualityRun => Boolean(r));
    const markOf = (x: number) => (x >= 1 ? paint("green", "●") : x > 0 ? paint("yellow", "◐") : paint("red", "○"));
    printTable(
      [{ head: "Question" }, { head: "Kind" }, ...setups.map((r) => ({ head: r.distinct ? "hybrid, 1/page" : r.mode })), { head: "" }],
      q.queries.map((x) => [
        x.id,
        [x.kind, "dim"],
        ...setups.map((r) => `   ${markOf(r.perQuery.find((p) => p.id === x.id)?.recall5 ?? 0)}`),
        [x.query.length > 52 ? x.query.slice(0, 51) + "…" : x.query, "dim"],
      ]),
    );
  }
  footer([`embedder ${q.embeddingModel}`, file && shortPath(file), "--answers shows what each setup retrieved"]);
}

/** What the default setups retrieved for every question, correct pages marked. */
export function printQualityAnswers(q: QualityResult) {
  const find = (mode: string, distinct: boolean) => q.runs.find((r) => r.collection === DEFAULT.collection && r.backend === DEFAULT.backend && r.mode === mode && r.distinct === distinct);
  const setups: [string, QualityRun | undefined][] = [
    ["vector", find("vector", false)],
    ["keyword", find("keyword", false)],
    ["hybrid", find("hybrid", false)],
    ["hybrid, one per page", find("hybrid", true)],
  ];
  heading("What was retrieved", `top 5 per question, ${chunkLabel(DEFAULT.collection)}, ${DEFAULT.backend}  ·  ✓ a correct page`);
  for (const x of q.queries) {
    console.log();
    console.log(`  ${paint("bold", x.id)}  ${x.query}`);
    console.log(paint("dim", `      correct: ${x.relevant.map(page).join(", ")}`));
    for (const [name, r] of setups) {
      const top = r?.perQuery.find((p) => p.id === x.id)?.top.slice(0, 5) ?? [];
      const shown = top.map((d) => (x.relevant.includes(d) ? paint("green", `✓ ${page(d)}`) : paint("dim", page(d)))).join(paint("dim", ", "));
      wrapText(shown, "", Infinity, textWidth() - 30).forEach((l, i) => console.log(`    ${i ? " ".repeat(22) : name.padEnd(22)}${l}`));
    }
  }
}

/**
 * The judge's verdicts on retrieved pages that were not labelled relevant, set against the labels
 * as they are now: pages since added to a question's labels, and how many were left as misses.
 */
export function printLabelCheck(check: LabelCheck, q: Pick<QualityResult, "queries">, file?: string) {
  const relevant = check.verdicts.filter((v) => v.verdict === "relevant");
  const partly = check.verdicts.filter((v) => v.verdict === "partly");
  const labelled = (v: LabelCheck["verdicts"][number]) => q.queries.find((x) => x.id === v.query)?.relevant.includes(v.doc) ?? false;
  const added = relevant.filter(labelled);
  const pending = relevant.filter((v) => !labelled(v));
  heading("Label check", `${check.judge} looked at ${check.checked} retrieved pages that were not labelled as correct${check.date ? `  ·  ${dated(check.date)}` : ""}`);
  printNote(
    `It judged ${relevant.length} as answering the question and ${partly.length} as partly relevant${check.failed ? ` (${check.failed} pages could not be checked: ${check.failedReason ?? "the judge call failed after retries"})` : ""}. ` +
      `After review by hand, ${added.length} are now labelled correct; the other ${pending.length} stay misses (overview pages, lint pages, or the topic only appears in an example). ` +
      `To change a label, edit the question's "relevant" list in evals/datasets/retrieval-queries.json.`,
  );
  for (const v of added) {
    console.log(`  ${paint("green", "added")}  ${paint("bold", v.query)}  ${page(v.doc)}`);
    wrapText(v.reason, "", Infinity, textWidth() - 9).forEach((l) => console.log(paint("dim", `         ${l}`)));
  }
  footer([check.hostedSpendUSD !== undefined && `hosted spend $${check.hostedSpendUSD.toFixed(4)}`, file && shortPath(file)]);
}

// ── backends ────────────────────────────────────────────────────────────────────────────────────

interface Percentiles {
  p50: number;
  p95: number;
  p99: number;
}
export interface FilterResult {
  name: string;
  prefix: string;
  documents: number;
  chunks: number;
  share: number;
  /** Share of the exact filtered top 10 that the approximate search also returned. */
  recall: number;
  /** Queries where the approximate search returned fewer results than it should have. */
  shortResults: number;
  p50: number;
}
export interface BackendRow {
  collection: string;
  backend: string;
  annRecallAt10: number;
  vector: Percentiles;
  keyword: Percentiles;
  hybrid: Percentiles;
  vectorQps: number;
  keywordQps: number;
  hybridQps: number;
  filters: FilterResult[];
}
export interface BackendsResult {
  date?: string;
  reps: number;
  concurrency: number;
  rows: BackendRow[];
  ingest?: IngestReport[];
}

export function printBackendsReport(b: BackendsResult, file?: string) {
  const backends = [...new Set(b.rows.map((r) => r.backend))];
  const collections = [...new Set(b.rows.map((r) => r.collection))];
  const ingest = (collection: string) => b.ingest?.find((r) => r.collection === collection);
  const med = (name: string, get: (r: BackendRow) => number) => median(b.rows.filter((r) => r.backend === name).map(get));
  const versus = (get: (r: BackendRow) => number, format: (x: number) => string, higherIsBetter = false) => {
    const values = backends.map((n) => med(n, get));
    const best = values.indexOf(higherIsBetter ? Math.max(...values) : Math.min(...values));
    const other = values.find((_, i) => i !== best)!;
    const times = Math.max(values[best]!, other) / Math.max(Math.min(values[best]!, other), 1e-9);
    return `${backends.map((n, i) => `${paint(BACKEND_STYLE[n] ?? "reset", n)} ${format(values[i]!)}`).join(" vs ")}${backends.length > 1 && times >= 1.2 ? paint("dim", ` (${backends[best]} ${times.toFixed(1)}× ${higherIsBetter ? "higher" : "faster"})`) : paint("dim", " (about the same)")}`;
  };

  heading("What we found", `medians over the ${collections.length} collections${b.date ? `  ·  ${dated(b.date)}` : ""}`);
  const lines: [string, string][] = [
    ["Vector search", versus((r) => r.vector.p50, dbMs)],
    ["Keyword search", versus((r) => r.keyword.p50, dbMs)],
    ["Hybrid search", versus((r) => r.hybrid.p50, dbMs)],
    ["Hybrid per second", versus((r) => r.hybridQps, (x) => Math.round(x).toLocaleString("en-US"), true)],
    ["Index accuracy", `${backends.map((n) => `${n} finds ${pct(mean(b.rows.filter((r) => r.backend === n).map((r) => r.annRecallAt10)))}`).join(" · ")} of the exact top 10 ${paint("dim", "(the approximate HNSW index against scanning every vector)")}`],
  ];
  for (const n of backends) {
    const filters = b.rows.filter((r) => r.backend === n).flatMap((r) => r.filters ?? []);
    if (!filters.length) continue;
    const worst = filters.reduce((a, f) => (f.recall < a.recall ? f : a), filters[0]!);
    const short = sum(filters.map((f) => f.shortResults));
    lines.push([
      `Filters (${n})`,
      worst.recall >= 0.995 && short === 0
        ? `${paint("green", "finds the exact filtered top 10 with every filter")}, down to a single page (${pct(Math.min(...filters.map((f) => f.share)))} of the chunks)`
        : `${paint(worst.recall < 0.9 ? "red" : "yellow", `finds as little as ${pct(worst.recall)} of the exact filtered top 10`)} with "${worst.name}" (${pct(worst.share)} of the chunks)${short ? paint("red", `, and returned too few results ${short} times`) : ""}`,
    ]);
  }
  const disk = (n: string) => sum(collections.map((c) => ingest(c)?.stores[n]?.bytes ?? 0));
  if (b.ingest) lines.push(["Disk", backends.map((n) => `${n} ${formatMB(disk(n))}`).join(" · ") + paint("dim", " (all collections)")]);
  printLines(lines);
  const sizes = collections.map((c) => ingest(c)?.chunks).filter((n): n is number => n !== undefined);
  const range = sizes.length ? `${Math.min(...sizes).toLocaleString("en-US")}–${Math.max(...sizes).toLocaleString("en-US")}` : "these";
  printNote(`At ${range} chunks, every search takes a few milliseconds, far less than embedding the question, so speed does not decide between them here. The differences mostly reflect request overhead (REST/JSON vs the Postgres protocol), not the index.`);

  heading("Speed per collection", `${b.reps} passes over the questions one at a time; per second: ${b.concurrency} at a time`);
  const rows: Cell[][] = [];
  for (const [ci, collection] of collections.entries()) {
    if (ci) rows.push(SEPARATOR);
    for (const r of b.rows.filter((x) => x.collection === collection)) {
      const store = ingest(collection)?.stores[r.backend];
      rows.push([
        `${chunkLabel(collection)} · ${ingest(collection)?.chunks.toLocaleString("en-US") ?? "?"}`,
        backendCell(r.backend),
        `${dbMs(r.vector.p50)} / ${dbMs(r.vector.p95)}`,
        `${dbMs(r.keyword.p50)} / ${dbMs(r.keyword.p95)}`,
        `${dbMs(r.hybrid.p50)} / ${dbMs(r.hybrid.p95)}`,
        `${r.vectorQps.toLocaleString("en-US")} / ${r.hybridQps.toLocaleString("en-US")}`,
        pct(r.annRecallAt10),
        store ? formatMB(store.bytes) : "–",
      ]);
    }
  }
  printTable(
    [
      { head: "Collection · chunks" },
      { head: "Backend" },
      { head: "Vector (median / 95th)", align: "r" },
      { head: "Keyword", align: "r" },
      { head: "Hybrid", align: "r" },
      { head: "Per second (vec / hyb)", align: "r" },
      { head: "Index finds", align: "r" },
      { head: "Disk", align: "r" },
    ],
    rows,
  );
  printNote("Times are database time only; the question is embedded once beforehand. 95th: 1 in 20 searches was slower than this. Index finds: share of the exact top 10 the approximate index returned.");

  const withFilters = b.rows.filter((r) => r.filters?.length);
  if (withFilters.length) {
    heading("Filtered search", "does the approximate index still return the right chunks when a filter keeps only a few?");
    const filterRows: Cell[][] = [];
    for (const [ci, collection] of collections.entries()) {
      if (ci) filterRows.push(SEPARATOR);
      const pair = withFilters.filter((r) => r.collection === collection);
      for (const [fi, f] of (pair[0]?.filters ?? []).entries()) {
        filterRows.push([
          fi ? "" : chunkLabel(collection),
          f.name,
          `${pct(f.share)} (${f.chunks.toLocaleString("en-US")})`,
          ...pair.flatMap((r): Cell[] => {
            const x = r.filters[fi]!;
            return [[pct(x.recall), x.recall >= 0.995 ? "green" : x.recall >= 0.9 ? "yellow" : "red"], [String(x.shortResults), x.shortResults ? "red" : "dim"], dbMs(x.p50)];
          }),
        ]);
      }
    }
    printTable(
      [{ head: "Collection" }, { head: "Filter" }, { head: "Keeps", align: "r" }, ...withFilters.filter((r) => r.collection === collections[0]).flatMap(() => [{ head: "Finds", align: "r" as const }, { head: "Too few", align: "r" as const }, { head: "Median", align: "r" as const }])],
      filterRows,
      backends.map((n, i) => ({ label: n, from: 3 + i * 3, to: 5 + i * 3, style: BACKEND_STYLE[n] })),
    );
    printNote("Keeps: share (and number) of chunks the filter matches. Finds: share of the exact filtered top 10 the approximate search returned. Too few: questions where it returned fewer than 10 results although enough chunks matched. At this size Postgres may skip the vector index for a selective filter and scan the matching rows exactly, so a perfect score here does not prove the index copes with filters at scale.");
    console.log();
    console.log(paint("bold", "  Filters"));
    for (const f of withFilters[0]!.filters) console.log(`    ${f.name.padEnd(22)} ${paint("dim", `${f.prefix}  ·  ${f.documents} page${f.documents === 1 ? "" : "s"}`)}`);
  }
  footer([file && shortPath(file), "write, index and disk figures from eval:prepare"]);
}
