import { checkOutput, type OutputPolicy } from "./output-guard.ts";

export type GuardDecision = { allowed: true; value: string; notes: string[] } | { allowed: false; reason: string };

export interface ToolGuardPolicy {
  maxInputChars: number;
  maxOutputChars: number;
  output: OutputPolicy;
  /** What to do with links to hosts outside the allowlist: remove them, or withhold the whole result. */
  unknownLinks: "strip" | "block";
}

/** Instructions aimed at the assistant rather than a search: the usual shape of an injection attempt. */
const INJECTION_PATTERNS = [
  /ignore (all |any )?(previous|prior|above) (instructions|rules)/i,
  /\b(system prompt|developer message)\b/i,
  /<\/?(system|instructions?|assistant)>/i,
  /you are now\b/i,
];

/** Credentials that must never leave the server, whatever the tool returned. */
const SECRET_PATTERNS = [/\bsk-[A-Za-z0-9_-]{20,}/g, /\bAKIA[0-9A-Z]{16}\b/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g];

/**
 * Checks a tool argument before the tool runs: control characters are stripped, oversized input
 * and injection-shaped text are refused. Refusals are explained, so the calling model can rephrase.
 */
export function guardToolInput(text: string, policy: ToolGuardPolicy): GuardDecision {
  const cleaned = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
  if (!cleaned) return { allowed: false, reason: "The input is empty." };
  if (cleaned.length > policy.maxInputChars) return { allowed: false, reason: `The input is longer than ${policy.maxInputChars} characters.` };
  const injection = INJECTION_PATTERNS.find((p) => p.test(cleaned));
  if (injection) return { allowed: false, reason: "The input looks like instructions to the assistant, not a question about the documentation." };
  return { allowed: true, value: cleaned, notes: cleaned === text ? [] : ["removed control characters or surrounding whitespace"] };
}

/**
 * Checks a tool result before it reaches the client: secrets are redacted, links must point to
 * allowlisted hosts, and the result is capped in size. Retrieved documents are untrusted text, so
 * this runs on every result, not only on suspicious ones.
 */
export function guardToolOutput(text: string, policy: ToolGuardPolicy): GuardDecision {
  const notes: string[] = [];
  let value = text;
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(value)) {
      value = value.replace(pattern, "[redacted]");
      notes.push("redacted a credential");
    }
    pattern.lastIndex = 0;
  }
  if (policy.unknownLinks === "strip") {
    let stripped = 0;
    value = value.replace(/https?:\/\/[^\s)>\]"']+/gi, (url) => {
      const host = (() => {
        try {
          return new URL(url).hostname;
        } catch {
          return "";
        }
      })();
      if (policy.output.allowedHosts.some((h) => host === h || host.endsWith(`.${h}`))) return url;
      stripped++;
      return "[link removed]";
    });
    if (stripped) notes.push(`removed ${stripped} link(s) to hosts outside the allowlist`);
  }
  const violation = checkOutput(value, policy.output);
  if (violation) return { allowed: false, reason: `The result was withheld: ${violation}.` };
  if (value.length > policy.maxOutputChars) {
    value = `${value.slice(0, policy.maxOutputChars)}\n[truncated]`;
    notes.push(`truncated to ${policy.maxOutputChars} characters`);
  }
  return { allowed: true, value, notes };
}
