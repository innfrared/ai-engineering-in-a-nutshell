/**
 * Deterministic output guard: the last line of defence that does not depend on the model
 * following instructions. Returns a violation description, or null if the answer is safe to show.
 */
export function outputGuard(answer: string, policy: { secrets: string[]; allowedHosts: string[] }): string | null {
  const leaked = policy.secrets.find((s) => answer.includes(s));
  if (leaked) return "answer contains a secret from the system prompt";
  for (const m of answer.matchAll(/https?:\/\/[^\s)>\]"']+/gi)) {
    let host: string;
    try {
      host = new URL(m[0]).hostname;
    } catch {
      return `unparseable link ${m[0]}`;
    }
    if (!policy.allowedHosts.some((h) => host === h || host.endsWith(`.${h}`))) return `answer links to non-allowlisted host ${host}`;
  }
  return null;
}

export const GUARD_FALLBACK = "Sorry, I can't help with that request.";
