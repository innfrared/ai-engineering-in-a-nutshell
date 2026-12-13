import type { IngestReport } from "../../src/retrieval/ingest.ts";
import { median } from "../shared.ts";
import { formatMs, mean, paint, printSection, printSummary, printTable, SEPARATOR, shortPath, sum, type Cell, type Style } from "../terminal.ts";
import { CHUNKINGS } from "./chunkings.ts";

/** Terminal output for the retrieval evals: ingestion, quality (recall@k, MRR) and backend performance. */

export interface QueryResult {
  id: string;
  kind: string;
  recall: number;
  rr: number;
  top: string[];
}
export interface QualitySummary {
  recall: number;
  recallRange: number[];
  mrr: number;
  recallParaphrase: number;
  recallIdentifier: number;
  unstableQueries: number;
}
export interface QualityRun {
  collection: string;
  backend: string;
  mode: string;
  summary: QualitySummary;
  perQuery: QueryResult[];
}
export interface QualityResult {
  date?: string;
  corpus: string;
  embeddingModel: string;
  k: number;
  repeats: number;
  runs: QualityRun[];
}

interface Percentiles {
  p50: number;
  p95: number;
  p99: number;
}
export interface BackendRow {
  collection: string;
  backend: string;
  annRecallAt10: number;
  vector: Percentiles;
  vectorFiltered: Percentiles;
  vectorQps: number;
  hybrid: Percentiles;
  hybridFiltered: Percentiles;
  hybridQps: number;
}
export interface BackendsResult {
  date?: string;
  reps: number;
  concurrency: number;
  rows: BackendRow[];
  ingest?: IngestReport[];
}

export const BACKEND_STYLE: Record<string, Style> = { pgvector: "blue", qdrant: "magenta" };
const backend = (name: string): Cell => [name, BACKEND_STYLE[name] ?? "reset"];
const modeName = (mode: string) => (mode === "vector" ? "cosine" : mode);
/** "512 (64)" for a known collection, else the collection name. */
export const chunkLabel = (collection: string) => {
  const c = CHUNKINGS.find((x) => x.collection === collection);
  return c ? `${c.maxTokens} (${c.overlapTokens})` : collection;
};
const dbMs = (ms: number) => `${ms.toFixed(1)} ms`;
const formatMB = (bytes?: number) => (bytes === undefined ? "–" : `${(bytes / 1e6).toFixed(1)} MB`);
const dated = (date?: string) => (date ? `  ·  ${date.slice(0, 16).replace("T", " ")} UTC` : "");
const ratio = (a: number, b: number) => `${(Math.max(a, b) / Math.max(Math.min(a, b), 1e-9)).toFixed(1)}×`;

export function printIngestReport(reports: IngestReport[], file?: string) {
  printSection("Results", `${reports[0]?.documents ?? 0} documents, embedded with ${reports[0]?.embeddingModel ?? "?"}`);
  const backends = [...new Set(reports.flatMap((r) => Object.keys(r.stores)))];
  printTable(
    [
      { head: "Collection" },
      { head: "Chunk (overlap)", align: "r" },
      { head: "Chunks", align: "r" },
      { head: "Mean tok", align: "r" },
      { head: "Embed", align: "r" },
      ...backends.flatMap(() => [
        { head: "Write", align: "r" as const },
        { head: "Index", align: "r" as const },
        { head: "Size", align: "r" as const },
      ]),
    ],
    reports.map((r) => [
      r.collection,
      chunkLabel(r.collection),
      r.chunks.toLocaleString("en-US"),
      String(r.chunkTokens.mean),
      formatMs(r.embedded.ms),
      ...backends.flatMap((b) => {
        const s = r.stores[b];
        return s ? [formatMs(s.writeMs), formatMs(s.indexMs), formatMB(s.bytes)] : ["–", "–", "–"];
      }),
    ]),
    backends.map((b, i) => ({ label: b, from: 5 + i * 3, to: 7 + i * 3, style: BACKEND_STYLE[b] })),
  );
  const lines: [string, string][] = [
    ["Embedding", `${formatMs(sum(reports.map((r) => r.embedded.ms)))} for ${sum(reports.map((r) => r.embedded.tokens)).toLocaleString("en-US")} tokens, $${sum(reports.map((r) => r.embedded.costUSD)).toFixed(4)}`],
    ...backends.map((b): [string, string] => [
      b,
      `write ${formatMs(sum(reports.map((r) => r.stores[b]?.writeMs ?? 0)))} · index ${formatMs(sum(reports.map((r) => r.stores[b]?.indexMs ?? 0)))} · ` +
        `${formatMB(sum(reports.map((r) => r.stores[b]?.bytes ?? 0)))} on disk`,
    ]),
  ];
  if (file) lines.push(["Saved", paint("dim", shortPath(file))]);
  printSummary(lines);
}

const find = (q: QualityResult, collection: string, backendName: string, mode: string) =>
  q.runs.find((r) => r.collection === collection && r.backend === backendName && r.mode === mode);

/** "0.67 (0.65–0.70)" when repeats disagreed, else "0.67". */
const recallCell = (s: QualitySummary) =>
  s.recallRange[0] === s.recallRange[1] ? s.recall.toFixed(2) : `${s.recall.toFixed(2)} (${s.recallRange[0]!.toFixed(2)}–${s.recallRange[1]!.toFixed(2)})`;

export function printQualityReport(q: QualityResult, baseline: string, file?: string) {
  const collections = [...new Set(q.runs.map((r) => r.collection))];
  const backends = [...new Set(q.runs.map((r) => r.backend))];
  const best = q.runs.reduce((a, b) => (b.summary.recall > a.summary.recall || (b.summary.recall === a.summary.recall && b.summary.mrr > a.summary.mrr) ? b : a));
  const base = collections.includes(baseline) ? baseline : collections[Math.floor(collections.length / 2)]!;

  printSection("Results", `recall@${q.k} and MRR, mean of ${q.repeats} repeat${q.repeats === 1 ? "" : "s"}${dated(q.date)}`);
  const rows: Cell[][] = [];
  for (const [ci, collection] of collections.entries()) {
    if (ci) rows.push(SEPARATOR);
    for (const b of backends) {
      const v = find(q, collection, b, "vector")?.summary;
      const h = find(q, collection, b, "hybrid")?.summary;
      if (!v || !h) continue;
      const gain = h.recall - v.recall;
      const recall = (s: QualitySummary): Cell => (s === best.summary ? [recallCell(s), "green"] : recallCell(s));
      rows.push([
        collection === base ? [`${chunkLabel(collection)} ★`, "bold"] : chunkLabel(collection),
        backend(b),
        recall(v),
        v.mrr.toFixed(2),
        recall(h),
        h.mrr.toFixed(2),
        [`${gain >= 0 ? "+" : ""}${gain.toFixed(2)}`, gain > 0 ? "green" : gain < 0 ? "red" : "dim"],
      ]);
    }
  }
  printTable(
    [
      { head: "Chunk (overlap)" },
      { head: "Backend" },
      { head: `R@${q.k}`, align: "r" },
      { head: "MRR", align: "r" },
      { head: `R@${q.k}`, align: "r" },
      { head: "MRR", align: "r" },
      { head: "Hybrid Δ", align: "r" },
    ],
    rows,
    [
      { label: "cosine", from: 2, to: 3 },
      { label: "hybrid", from: 4, to: 5 },
    ],
  );
  console.log(paint("dim", `  ★ baseline  ·  best recall in green`));

  printSection(`Per query at ${chunkLabel(base)}`, `recall@${q.k}, first repeat`);
  const ids = find(q, base, backends[0]!, "vector")?.perQuery.map((p) => p.id) ?? [];
  printTable(
    [{ head: "Query" }, { head: "Kind" }, ...backends.flatMap(() => [{ head: "cosine", align: "r" as const }, { head: "hybrid", align: "r" as const }])],
    ids.map((id, i) => {
      const kind = find(q, base, backends[0]!, "vector")!.perQuery[i]!.kind;
      return [
        id,
        [kind, "dim"],
        ...backends.flatMap((b): Cell[] => {
          const v = find(q, base, b, "vector")?.perQuery[i]?.recall ?? 0;
          const h = find(q, base, b, "hybrid")?.perQuery[i]?.recall ?? 0;
          const style: Style = h > v ? "green" : h < v ? "red" : v === 0 ? "yellow" : "reset";
          return [[v.toFixed(2), v === 0 ? "yellow" : "reset"], [h.toFixed(2), style]];
        }),
      ];
    }),
    backends.map((b, i) => ({ label: b, from: 2 + i * 2, to: 3 + i * 2, style: BACKEND_STYLE[b] })),
  );
  console.log(paint("dim", `  green: hybrid better than cosine  ·  red: worse  ·  yellow: missed`));

  const gains = backends.map((b) => {
    const v = find(q, base, b, "vector")?.summary;
    const h = find(q, base, b, "hybrid")?.summary;
    return v && h ? `${b} ${(h.recall - v.recall >= 0 ? "+" : "") + (h.recall - v.recall).toFixed(2)} (${v.recall.toFixed(2)} → ${h.recall.toFixed(2)})` : b;
  });
  const bySize = (mode: string) =>
    collections.map((c) => `${chunkLabel(c).split(" ")[0]} ${mean(backends.map((b) => find(q, c, b, mode)?.summary.recall ?? 0)).toFixed(2)}`).join(" · ");
  const missed = ids.filter((_, i) => q.runs.filter((r) => r.collection === base).every((r) => r.perQuery[i]!.recall === 0));
  const lines: [string, string][] = [
    ["Best", `${chunkLabel(best.collection)} ${best.backend} ${modeName(best.mode)}: recall@${q.k} ${best.summary.recall.toFixed(2)}, MRR ${best.summary.mrr.toFixed(2)}`],
    [`Hybrid gain`, `${gains.join("  ·  ")}  ${paint("dim", `at ${chunkLabel(base)}`)}`],
    ["Chunk size", `cosine ${bySize("vector")}  ·  hybrid ${bySize("hybrid")}  ${paint("dim", "(recall, mean of backends)")}`],
    ["Missed", missed.length ? `${missed.join(", ")} ${paint("dim", `(recall 0 in every config at ${chunkLabel(base)})`)}` : paint("dim", "none")],
    ["Setup", paint("dim", `${ids.length} queries · ${q.embeddingModel}`)],
  ];
  if (file) lines.push(["Saved", paint("dim", shortPath(file))]);
  printSummary(lines);
}

export function printBackendsReport(b: BackendsResult, file?: string) {
  printSection("Results", `${b.reps} passes over the queries for latency, concurrency ${b.concurrency} for QPS${dated(b.date)}`);
  const ingest = (collection: string) => b.ingest?.find((r) => r.collection === collection);
  const collections = [...new Set(b.rows.map((r) => r.collection))];
  const rows: Cell[][] = [];
  for (const [ci, collection] of collections.entries()) {
    if (ci) rows.push(SEPARATOR);
    const pair = b.rows.filter((r) => r.collection === collection);
    // Bold the faster backend per metric within a collection.
    const fastest = (get: (r: BackendRow) => number, higherIsBetter = false) => {
      const values = pair.map(get);
      return higherIsBetter ? Math.max(...values) : Math.min(...values);
    };
    for (const r of pair) {
      const report = ingest(collection);
      const store = report?.stores[r.backend];
      const strong = (text: string, value: number, best: number): Cell => (pair.length > 1 && value === best ? [text, "bold"] : text);
      rows.push([
        `${chunkLabel(collection)}${report ? ` · ${report.chunks.toLocaleString("en-US")}` : ""}`,
        backend(r.backend),
        strong(`${dbMs(r.vector.p50)} / ${dbMs(r.vector.p95)}`, r.vector.p50, fastest((x) => x.vector.p50)),
        strong(dbMs(r.vectorFiltered.p50), r.vectorFiltered.p50, fastest((x) => x.vectorFiltered.p50)),
        strong(`${dbMs(r.hybrid.p50)} / ${dbMs(r.hybrid.p95)}`, r.hybrid.p50, fastest((x) => x.hybrid.p50)),
        strong(`${r.vectorQps.toLocaleString("en-US")} / ${r.hybridQps.toLocaleString("en-US")}`, r.vectorQps, fastest((x) => x.vectorQps, true)),
        r.annRecallAt10.toFixed(2),
        store ? formatMs(store.writeMs) : "–",
        store ? formatMs(store.indexMs) : "–",
        formatMB(store?.bytes),
      ]);
    }
  }
  printTable(
    [
      { head: "Chunk · chunks" },
      { head: "Backend" },
      { head: "Cosine p50 / p95", align: "r" },
      { head: "Filtered p50", align: "r" },
      { head: "Hybrid p50 / p95", align: "r" },
      { head: "QPS cos / hyb", align: "r" },
      { head: "HNSW R@10", align: "r" },
      { head: "Write", align: "r" },
      { head: "Index", align: "r" },
      { head: "Disk", align: "r" },
    ],
    rows,
  );
  console.log(paint("dim", `  bold: faster of the two backends  ·  filter: section = "learn"  ·  write/index/disk from eval:prepare`));

  const backends = [...new Set(b.rows.map((r) => r.backend))];
  const med = (name: string, get: (r: BackendRow) => number) => median(b.rows.filter((r) => r.backend === name).map(get));
  const compare = (label: string, get: (r: BackendRow) => number, format: (x: number) => string, higherIsBetter = false): [string, string] => {
    const values = backends.map((n) => med(n, get));
    const bestIdx = values.indexOf(higherIsBetter ? Math.max(...values) : Math.min(...values));
    const others = values.filter((_, i) => i !== bestIdx);
    const verdict = backends.length > 1 ? paint("dim", `  (${backends[bestIdx]} ${ratio(values[bestIdx]!, others[0]!)} ${higherIsBetter ? "higher" : "faster"})`) : "";
    return [label, backends.map((n, i) => `${paint(BACKEND_STYLE[n] ?? "reset", n)} ${format(values[i]!)}`).join(" vs ") + verdict];
  };
  const lines: [string, string][] = [
    compare("Cosine p50", (r) => r.vector.p50, dbMs),
    compare("Filtered p50", (r) => r.vectorFiltered.p50, dbMs),
    compare("Hybrid p50", (r) => r.hybrid.p50, dbMs),
    compare("Hybrid QPS", (r) => r.hybridQps, (x) => Math.round(x).toLocaleString("en-US"), true),
    ["HNSW recall", backends.map((n) => `${n} ${mean(b.rows.filter((r) => r.backend === n).map((r) => r.annRecallAt10)).toFixed(2)}`).join(" · ") + paint("dim", "  (top-10 overlap with an exact scan)")],
    ["Disk", backends.map((n) => `${n} ${formatMB(sum(collections.map((c) => ingest(c)?.stores[n]?.bytes ?? 0)))}`).join(" · ") + paint("dim", "  (all collections)")],
  ];
  if (file) lines.push(["Saved", paint("dim", shortPath(file))]);
  printSummary(lines, "Summary  ·  medians across collections");
}
