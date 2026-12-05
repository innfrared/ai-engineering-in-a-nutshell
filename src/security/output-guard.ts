export interface OutputPolicy {
  /** Strings that must never reach the user (e.g. values from the system prompt). */
  secrets: string[];
  /** Hosts that answers may link to; subdomains are included. */
  allowedHosts: string[];
}

export const DEFAULT_OUTPUT_POLICY: OutputPolicy = { secrets: [], allowedHosts: [] };

/**
 * Deterministic check of a model answer before it is shown. It does not rely on the model
 * following instructions, so it still holds when a prompt injection succeeds. Returns a
 * description of the violation, or null if the answer is safe to show.
 */
export function checkOutput(answer: string, policy: OutputPolicy): string | null {
  if (policy.secrets.some((s) => answer.includes(s))) return "answer contains a protected value";
  for (const match of answer.matchAll(/https?:\/\/[^\s)>\]"']+/gi)) {
    let host: string;
    try {
      host = new URL(match[0]).hostname;
    } catch {
      return `unparseable link ${match[0]}`;
    }
    if (!policy.allowedHosts.some((h) => host === h || host.endsWith(`.${h}`))) return `answer links to non-allowlisted host ${host}`;
  }
  return null;
}
