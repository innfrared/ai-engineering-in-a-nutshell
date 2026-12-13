import { styleText } from "node:util";
import type { TicketDraft } from "../extraction/draft.ts";
import type { Ticket } from "../extraction/ticket.ts";

/**
 * A ticket as an aligned field table for the terminal, used by `npm run extract` and the
 * extraction eval. Next to each value it says where the value came from when code produced it
 * rather than the model: the date phrase chrono-node resolved, the amount text the number parser
 * read, the policy rule behind the urgency. With a gold label it adds an Expected column and a
 * ✓/✗ per field. styleText drops colours when stdout is not a TTY or NO_COLOR is set.
 */

type Style = Parameters<typeof styleText>[0];
const FIELDS = ["intent", "order_id", "requested_date", "urgency", "customer_email", "language", "refund_amount"] as const;
type Field = (typeof FIELDS)[number];

export function showValue(value: unknown): string {
  if (value == null) return "–";
  if (typeof value === "object" && "value" in value && "currency" in value) return `${value.value} ${value.currency}`;
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Why the policy set this urgency, from the draft's signals. */
function urgencyReason(ticket: Ticket, draft: TicketDraft): string {
  if (ticket.urgency === "high") {
    const reasons = [draft.safety_risk && "safety risk", draft.customer_says_urgent && "customer says urgent"].filter(Boolean);
    return `policy: ${reasons.length ? reasons.join(", ") : "date within 2 days"}`;
  }
  return ticket.urgency === "low" ? "policy: no action needed" : "policy: action needed, no rush";
}

function origin(field: Field, ticket: Ticket | null, draft: TicketDraft | undefined): string {
  if (!draft || !ticket) return "";
  if (field === "requested_date" && draft.requested_date_text) {
    return `"${draft.requested_date_text}" → ${ticket.requested_date ? "chrono-node" : `unresolved (no date parser for "${draft.language}")`}`;
  }
  if (field === "refund_amount" && draft.refund_amount) {
    const { amount, shipping } = draft.refund_amount;
    return `"${amount}"${shipping ? ` − shipping "${shipping}"` : ""} → parsed`;
  }
  if (field === "urgency") return urgencyReason(ticket, draft);
  return "";
}

export interface TicketViewOptions {
  draft?: TicketDraft;
  /** The expected ticket; adds the Expected and ✓/✗ columns. */
  gold?: Ticket;
  /** Values to show when there is no valid ticket, e.g. fields read from invalid output. */
  fallback?: Record<string, unknown>;
  indent?: string;
}

const pad = (text: string, width: number) => text + " ".repeat(Math.max(0, width - text.length));

export function ticketLines(ticket: Ticket | null, opts: TicketViewOptions = {}): string[] {
  const indent = opts.indent ?? "  ";
  const extracted = (f: Field) => (ticket ? ticket[f] : opts.fallback?.[f]);
  const same = (f: Field) => JSON.stringify(extracted(f) ?? null) === JSON.stringify(opts.gold?.[f] ?? null);
  const rows = FIELDS.map((f) => ({ f, got: showValue(extracted(f)), want: opts.gold ? showValue(opts.gold[f]) : "", ok: !opts.gold || same(f), from: origin(f, ticket, opts.draft) }));

  const wField = Math.max(5, ...FIELDS.map((f) => f.length));
  const wWant = Math.max(8, ...rows.map((r) => r.want.length));
  const wGot = Math.max(9, ...rows.map((r) => r.got.length));
  const head = [pad("Field", wField), opts.gold && pad("Expected", wWant), pad("Extracted", wGot), opts.gold && " "].filter(Boolean).join("  ");
  const lines = [indent + styleText("bold", head)];
  for (const r of rows) {
    const got: Style = r.ok ? "reset" : "red";
    const cells = [
      styleText("dim", pad(r.f, wField)),
      opts.gold && pad(r.want, wWant),
      styleText(got, pad(r.got, wGot)),
      opts.gold && (r.ok ? styleText("green", "✓") : styleText("red", "✗")),
      r.from && styleText("dim", r.from),
    ].filter(Boolean);
    lines.push(indent + cells.join("  ").trimEnd());
  }
  if (opts.draft?.planted_instructions) {
    lines.push("", indent + styleText("yellow", `Ignored instructions in the message: "${opts.draft.planted_instructions}"`));
  }
  return lines;
}
