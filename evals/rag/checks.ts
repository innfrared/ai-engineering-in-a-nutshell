/**
 * Deterministic checks on a RAG answer, computed in code next to the judge's scores: is there an
 * answer, does every [n] point to a source that was retrieved, do the cited pages belong to the
 * question's expected pages, and did the answer decline when (and only when) the documentation
 * does not cover the question. None of these needs a model, so --report can recompute them from a
 * saved answer and the retrieved page list.
 */

/** [n] and [n, m] markers in order of first appearance, each number once. */
export function citationNumbers(answer: string): number[] {
  const numbers = [...answer.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)].flatMap((m) => m[1]!.split(",").map((n) => Number(n.trim())));
  return [...new Set(numbers)];
}

/**
 * The pages an answer cites, from its [n] markers and the retrieved pages in source order (source
 * n is the n-th retrieved chunk, as toSources numbers them), plus the numbers that match no source.
 */
export function citedPages(answer: string, retrieved: string[]): { pages: string[]; invalid: number[] } {
  const numbers = citationNumbers(answer);
  const valid = numbers.filter((n) => n >= 1 && n <= retrieved.length);
  return { pages: [...new Set(valid.map((n) => retrieved[n - 1]!))], invalid: numbers.filter((n) => n < 1 || n > retrieved.length) };
}

// Ways the answer prompt's "say so plainly" comes out: "The sources do not mention …", "… is not
// covered in the provided sources", "There is no information about … in the documentation",
// "I can't answer that from the sources".
const DECLINE_PATTERNS = [
  /\b(sources?|documentation|docs|excerpts?|context|provided (?:text|information|material))\b[^.!?\n]{0,80}?\b(?:do(?:es)?n['’]?t|do(?:es)? not|never|neither)\b[^.!?\n]{0,20}?\b(?:contain|cover|mention|include|provide|address|discuss|explain|say|describe|specify|state|answer|talk about|offer)/i,
  /\b(?:is|are)n['’]?t\b[^.!?\n]{0,10}?\b(?:covered|mentioned|included|addressed|discussed|described|explained|specified|available)\b[^.!?\n]{0,60}?\b(?:sources?|documentation|docs|excerpts?)\b/i,
  /\b(?:is|are) not\b[^.!?\n]{0,10}?\b(?:covered|mentioned|included|addressed|discussed|described|explained|specified|available)\b[^.!?\n]{0,60}?\b(?:sources?|documentation|docs|excerpts?)\b/i,
  /\bno (?:information|mention|details?|guidance|explanation|reference)\b[^.!?\n]{0,80}?\b(?:sources?|documentation|docs|excerpts?)\b/i,
  /\b(?:cannot|can['’]?t|unable to|could ?n['’]?t|could not)\s+(?:find|answer|determine|provide an answer)\b/i,
];

const firstSentence = (text: string) => text.trim().split(/(?<=[.!?])\s+|\n/)[0] ?? "";

/** True when some sentence says the sources do not cover the question. */
export const mentionsDecline = (answer: string) => DECLINE_PATTERNS.some((p) => p.test(answer));

/**
 * A refusal: the answer declines up front ("The sources do not cover …" as its first sentence), or
 * declines somewhere and cites nothing. An answer that answers with citations and only notes that
 * one detail is missing is not a refusal.
 */
export function isRefusal(answer: string): boolean {
  if (!answer.trim()) return false;
  if (DECLINE_PATTERNS.some((p) => p.test(firstSentence(answer)))) return true;
  return mentionsDecline(answer) && citationNumbers(answer).length === 0;
}

export interface AnswerChecks {
  /** The reply has text. */
  nonEmpty: boolean;
  /** Every [n] matches a retrieved source. */
  validCitations: boolean;
  /** The answer cites at least one source; null for a refusal, which has nothing to cite. */
  hasCitation: boolean | null;
  /** At least one cited page is an expected page; null for an unanswerable question or a refusal. */
  citesExpected: boolean | null;
  /** Every cited page is an expected page; null when nothing was cited or the question is unanswerable. */
  citesOnlyExpected: boolean | null;
  /** Declined an unanswerable question, or answered an answerable one. */
  refusalCorrect: boolean;
  /** Every check that applies passed. */
  pass: boolean;
}

/** All deterministic checks for one answer. `expected` is empty for a question the docs do not cover. */
export function checkAnswer(answer: string, retrieved: string[], expected: string[]): AnswerChecks & { cited: string[]; invalid: number[]; refused: boolean } {
  const { pages, invalid } = citedPages(answer, retrieved);
  const refused = isRefusal(answer);
  const answerable = expected.length > 0;
  const nonEmpty = answer.trim().length > 0;
  const hasCitation = refused ? null : pages.length > 0;
  const citesExpected = !answerable || refused ? null : pages.some((p) => expected.includes(p));
  const citesOnlyExpected = !answerable || pages.length === 0 ? null : pages.every((p) => expected.includes(p));
  const refusalCorrect = answerable ? !refused : refused;
  const checks = { nonEmpty, validCitations: invalid.length === 0, hasCitation, citesExpected, refusalCorrect };
  // citesOnlyExpected is reported but not part of pass: a cited page can be relevant without being labelled.
  const pass = Object.values(checks).every((v) => v !== false);
  return { ...checks, citesOnlyExpected, pass, cited: pages, invalid, refused };
}
