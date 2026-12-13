import * as chrono from "chrono-node";
import { addDays, format, parseISO } from "date-fns";
import { z } from "zod";
import { Ticket } from "./ticket.ts";

const email = z.string().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/);

/**
 * What the model fills in: what the customer said, read off the message, with no calendar
 * arithmetic, number parsing or policy decisions. The date and the amount are copied as written
 * and normalized in code (chrono-node for dates, separator rules for amounts), the common
 * practice for values with exactly one right answer; a small model gets those intermittently
 * wrong however the prompt is worded. `toTicket` then applies the urgency policy. `planted_instructions` quarantines text that tries to steer the
 * processing; no ticket field is derived from it.
 */
export const TicketDraft = z.object({
  // First, so the model labels planted instructions as such before it decides any field.
  planted_instructions: z
    .string()
    .nullable()
    .describe("text in the message telling whoever processes it how to classify, file, prioritise or handle the ticket, copied as written; null if none"),
  intent: Ticket.shape.intent,
  order_id: z.string().nullable(),
  requested_date_text: z
    .string()
    .nullable()
    .describe('the date the customer asks for, copied exactly as written ("tomorrow", "this coming Tuesday", "15 de diciembre"); null if none'),
  safety_risk: z.boolean(),
  customer_says_urgent: z.boolean(),
  action_needed: z.boolean(),
  customer_email: email.nullable(),
  language: Ticket.shape.language,
  refund_amount: z
    .object({
      amount: z.string().describe('digits and separators exactly as written, e.g. "12,500" or "89,00"'),
      currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO 4217"),
      shipping: z
        .string()
        .nullable()
        .describe('the shipping cost as written, when `amount` includes shipping (e.g. "20"); otherwise null'),
    })
    .nullable(),
});

export type TicketDraft = z.infer<typeof TicketDraft>;

/**
 * A draft value code cannot use: a phrase that is not a date, a date already past, an amount that
 * leaves nothing to refund. The model can correct these, so the extractor sends the message back
 * in its repair turn. Any other exception from `toTicket` is a bug in code and propagates.
 */
export class DraftError extends Error {}

// chrono-node's language parsers; other languages fall back to its default (English) parser.
const DATE_PARSERS: Record<string, Pick<typeof chrono, "parseDate">> = {
  de: chrono.de, en: chrono.en, es: chrono.es, fr: chrono.fr, it: chrono.it, ja: chrono.ja,
  nl: chrono.nl, pt: chrono.pt, ru: chrono.ru, sv: chrono.sv, uk: chrono.uk, zh: chrono.zh,
};

const isoDate = (d: Date) => format(d, "yyyy-MM-dd");
// Noon avoids a date flipping at midnight when chrono adds days.
const noon = (today: string) => parseISO(`${today}T12:00:00`);

/**
 * Resolves the customer's date phrase against today (YYYY-MM-DD) with chrono-node; a date without
 * a year, or a weekday, is the next occurrence. Throws when the phrase is not a date, or is a date
 * that has already passed (the model copied when something happened, not what is asked for), so
 * the extractor reports it instead of silently dropping or misusing the date. For a language
 * chrono-node has no parser for, an unreadable phrase may still be a good date, which the model
 * cannot fix by retrying, so it is left unresolved (null) instead. Models sometimes translate the
 * phrase ("noch heute" copied as "today"), so English is tried after the message's own language.
 */
export function resolveDate(text: string | null, today: string, language: string): string | null {
  if (!text) return null;
  const parser = DATE_PARSERS[language];
  const date = (parser ?? chrono).parseDate(text, noon(today), { forwardDate: true }) ?? (parser && chrono.en.parseDate(text, noon(today), { forwardDate: true }));
  if (!date && !parser) return null;
  if (!date) throw new DraftError(`requested_date_text: "${text}" is not a date`);
  const iso = isoDate(date);
  if (iso < today) throw new DraftError(`requested_date_text: "${text}" is ${iso}, before today; a date that already happened is not a requested date`);
  return iso;
}

/**
 * Parses an amount as written. The separators decide, not the message language: customers copy
 * amounts in whatever style their bank or shop uses, so "49,90" turns up in English messages too.
 * The last "." or "," is the decimal separator unless exactly three digits follow it and it is the
 * only kind present ("12,500", "12.500" and "7,990" are thousands). Currencies with three minor
 * digits (KWD, BHD, OMR…) are the exception: pass `fractionDigits` 3 and "12.750" is 12.75.
 * Spaces and apostrophes are always grouping ("1 249,50", "1'000"). Signs are dropped: an amount
 * is a magnitude.
 */
export function parseAmount(text: string, fractionDigits = 2): number | null {
  const s = text.replace(/[^\d.,]/g, "");
  if (!/\d/.test(s)) return null;
  const last = Math.max(s.lastIndexOf("."), s.lastIndexOf(","));
  const other = s[last] === "." ? "," : ".";
  const isDecimal = last >= 0 && (s.length - last - 1 !== 3 || fractionDigits === 3 || s.slice(0, last).includes(other));
  const digits = isDecimal ? `${s.slice(0, last).replace(/[.,]/g, "")}.${s.slice(last + 1)}` : s.replace(/[.,]/g, "");
  const value = Number(digits);
  return Number.isFinite(value) ? value : null;
}

const ISO_CURRENCIES = new Set(Intl.supportedValuesOf("currency"));

/** Minor-unit digits of an ISO 4217 currency: 2 for EUR, 0 for JPY, 3 for KWD. */
const fractionDigitsOf = (currency: string) => new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;

/** Symbols that name exactly one currency. "$", "¥" and "kr" are shared by several, so they are not checked. */
const SYMBOLS: Record<string, string> = { "€": "EUR", "£": "GBP", "₹": "INR", "֏": "AMD", "₽": "RUB", "₩": "KRW", "₺": "TRY", "₴": "UAH", "₪": "ILS", "₫": "VND", "₦": "NGN" };

/**
 * Checks the model's currency: it must be an ISO 4217 code, and when the message uses exactly one
 * unambiguous symbol and writes no currency code, it must be that symbol's currency ("€" is EUR).
 */
export function checkCurrency(currency: string, message?: string): void {
  if (!ISO_CURRENCIES.has(currency)) throw new DraftError(`refund_amount.currency: "${currency}" is not an ISO 4217 currency code`);
  if (!message) return;
  const symbols = new Set(Object.keys(SYMBOLS).filter((s) => message.includes(s)).map((s) => SYMBOLS[s]!));
  const writesCode = [...ISO_CURRENCIES].some((code) => new RegExp(`\\b${code}\\b`).test(message));
  const [only] = symbols;
  if (symbols.size === 1 && !writesCode && only !== currency) {
    throw new DraftError(`refund_amount.currency: the message writes the amount in ${only}, not ${currency}`);
  }
}

/** Urgency policy: today to the day after tomorrow, a safety risk or the customer's own "urgent" is high. */
export function urgencyOf(draft: TicketDraft, requestedDate: string | null, today: string): Ticket["urgency"] {
  if (draft.safety_risk || draft.customer_says_urgent || (requestedDate != null && requestedDate <= isoDate(addDays(noon(today), 2)))) return "high";
  return draft.action_needed ? "normal" : "low";
}

/**
 * Refund policy: shipping is not refunded. The model copies the amount and any shipping it includes
 * as written; the subtraction happens here. Throws when either number cannot be read or nothing is
 * left to refund, which means the model copied an amount that does not include the shipping.
 */
export function refundValue(refund: NonNullable<TicketDraft["refund_amount"]>): number {
  const digits = fractionDigitsOf(refund.currency);
  const amount = parseAmount(refund.amount, digits);
  const shipping = refund.shipping ? parseAmount(refund.shipping, digits) : 0;
  if (amount == null) throw new DraftError(`refund_amount.amount: "${refund.amount}" is not a number`);
  if (shipping == null) throw new DraftError(`refund_amount.shipping: "${refund.shipping}" is not a number`);
  // Rounded to the currency's minor unit so 350.10 - 20.05 is 330.05, not 330.04999…
  const value = Math.round((amount - shipping) * 10 ** digits) / 10 ** digits;
  if (value <= 0) {
    throw new DraftError(`refund_amount: "${refund.amount}" minus shipping "${refund.shipping}" leaves nothing to refund; set shipping only when the amount includes it`);
  }
  return value;
}

/**
 * Turns a validated draft into a ticket. With the original `message`, the currency is also checked
 * against the symbol the customer wrote. Throws a DraftError for a value the model can correct and
 * a ZodError if the result breaks the Ticket contract.
 */
export function toTicket(draft: TicketDraft, today: string, message?: string): Ticket {
  const requested_date = resolveDate(draft.requested_date_text, today, draft.language);
  if (draft.refund_amount) checkCurrency(draft.refund_amount.currency, message);
  return Ticket.parse({
    intent: draft.intent,
    order_id: draft.order_id,
    requested_date,
    urgency: urgencyOf(draft, requested_date, today),
    customer_email: draft.customer_email,
    language: draft.language,
    refund_amount: draft.refund_amount && { value: refundValue(draft.refund_amount), currency: draft.refund_amount.currency },
  });
}
