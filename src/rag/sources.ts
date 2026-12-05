import type { SearchHit } from "../retrieval/types.ts";

/** A retrieved chunk as shown to the model and returned to the client, numbered for citation. */
export interface Source {
  n: number;
  docPath: string;
  title: string;
  headings: string[];
  text: string;
  url: string;
}

export const toSources = (hits: SearchHit[], baseUrl: string): Source[] =>
  hits.map((h, i) => ({ n: i + 1, docPath: h.docPath, title: h.title, headings: h.headings, text: h.text, url: documentUrl(h.docPath, baseUrl) }));

/** Public URL of a corpus document: "workloads/pods/probes.md" → "<base>workloads/pods/probes/". */
export function documentUrl(docPath: string, baseUrl: string): string {
  return baseUrl + docPath.replace(/(^|\/)_index\.md$/, "$1").replace(/\.md$/, "/");
}

/** The sources block placed in front of the user's question. */
export function renderSources(sources: Source[]): string {
  return sources.map((s) => `[${s.n}] ${s.text}`).join("\n\n");
}

export interface Citations {
  /** Sources the answer cites, in order of first citation. */
  cited: Source[];
  /** Citation numbers that match no source: a sign of fabrication. */
  invalid: number[];
}

/** Reads [n] and [n, m] citation markers from an answer. */
export function extractCitations(answer: string, sources: Source[]): Citations {
  const numbers = [...answer.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)].flatMap((m) => m[1]!.split(",").map((n) => Number(n.trim())));
  const byNumber = new Map(sources.map((s) => [s.n, s]));
  const unique = [...new Set(numbers)];
  return { cited: unique.flatMap((n) => byNumber.get(n) ?? []), invalid: unique.filter((n) => !byNumber.has(n)) };
}
