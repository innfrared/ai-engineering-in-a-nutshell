import type { SearchHit } from "../retrieval/types.ts";

/**
 * A retrieved chunk once it becomes part of an answer: numbered so the model can cite it as [n],
 * with the public URL of its page so a client can link the citation. toSources builds sources from
 * search hits, renderSources writes them into the prompt, extractCitations checks the answer
 * against them, and sourcesAsEvidence hands them to the answer check.
 */
export interface Source {
  n: number;
  id: string;
  section: string;
  docPath: string;
  title: string;
  headings: string[];
  text: string;
  url: string;
}

export const toSources = (hits: SearchHit[], baseUrl: string): Source[] =>
  hits.map((h, i) => ({ n: i + 1, id: h.id, section: h.section, docPath: h.docPath, title: h.title, headings: h.headings, text: h.text, url: documentUrl(h.docPath, baseUrl) }));

export function documentUrl(docPath: string, baseUrl: string): string {
  return baseUrl + docPath.replace(/(^|\/)_?index\.md$/, "$1").replace(/\.md$/, "/");
}

export function renderSources(sources: Source[]): string {
  return sources.map((s) => `[${s.n}] ${s.text}`).join("\n\n");
}

export interface Citations {
  cited: Source[];
  invalid: number[];
}

/**
 * The citation check that runs on every answer given from documents: reads [n] and [n, m] markers
 * and returns the cited sources in order of first citation, plus any number that matches no source,
 * which means the model invented a citation. The chat API returns both, and the RAG eval counts
 * invalid citations.
 */
export function extractCitations(answer: string, sources: Source[]): Citations {
  const numbers = [...answer.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)].flatMap((m) => m[1]!.split(",").map((n) => Number(n.trim())));
  const byNumber = new Map(sources.map((s) => [s.n, s]));
  const unique = [...new Set(numbers)];
  return { cited: unique.flatMap((n) => byNumber.get(n) ?? []), invalid: unique.filter((n) => !byNumber.has(n)) };
}

export const sourcesAsEvidence = (sources: Source[]) => sources.map((s) => ({ label: `[${s.n}] ${s.title}`, content: s.text }));
