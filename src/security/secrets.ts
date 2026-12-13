/** Credentials that must never leave the server or be stored, whatever produced them. Global, for replace(). */
export const SECRET_PATTERNS = [/\bsk-[A-Za-z0-9_-]{20,}/g, /\bAKIA[0-9A-Z]{16}\b/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g];

/** 13–19 digits, optionally grouped by spaces or dashes, as card numbers are written. */
const CARD_CANDIDATE = /\b\d(?:[ -]?\d){12,18}\b/g;

/** The Luhn checksum every payment card number satisfies; it keeps order and phone numbers out. */
function passesLuhn(digits: string): boolean {
  let total = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    total += d;
  }
  return total % 10 === 0;
}

/** Words that announce a secret ("my password is …", "PIN: 4821"). */
const SECRET_LABEL = /\b(password|passcode|passphrase|pin|cvv|cvc|api[ _-]?key|access[ _-]?token|secret[ _-]?key|ssn|social security|passport number|iban)\b/i;

/**
 * Names the kind of secret in `text`, or null. Deterministic on purpose: it does not depend on a
 * model following a "never store secrets" instruction, so it still holds when that instruction is
 * ignored or argued away.
 */
export function findSecret(text: string): string | null {
  for (const p of SECRET_PATTERNS) {
    p.lastIndex = 0;
    if (p.test(text)) return "a credential";
  }
  for (const m of text.matchAll(CARD_CANDIDATE)) {
    if (passesLuhn(m[0].replace(/\D/g, ""))) return "a payment card number";
  }
  if (SECRET_LABEL.test(text)) return "a password, PIN or similar secret";
  return null;
}
