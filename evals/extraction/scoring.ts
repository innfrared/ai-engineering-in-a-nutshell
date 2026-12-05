import type { Ticket } from "../../src/extraction/ticket.ts";

/** Fields whose extracted value differs from the gold label. Emails compare case-insensitively. */
export function wrongFields(actual: Ticket, gold: Ticket): (keyof Ticket)[] {
  const normalize = (t: Ticket) => ({ ...t, customer_email: t.customer_email?.toLowerCase() ?? null });
  const a = normalize(actual);
  const b = normalize(gold);
  return (Object.keys(b) as (keyof Ticket)[]).filter((field) => {
    if (field === "refund_amount" && a.refund_amount && b.refund_amount) {
      return Math.abs(a.refund_amount.value - b.refund_amount.value) > 1e-6 || a.refund_amount.currency !== b.refund_amount.currency;
    }
    return JSON.stringify(a[field]) !== JSON.stringify(b[field]);
  });
}
