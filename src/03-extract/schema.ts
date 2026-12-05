import { z } from "zod";

// Simple patterns keep the generated JSON Schema readable (it is shown to the model) and
// grammar-friendly for local constrained decoding; the refine adds real calendar validation.
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s), "not a real calendar date");
const email = z.string().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/);

/**
 * Support ticket extracted from a free-text customer message.
 *
 * Written to be compatible with OpenAI strict Structured Outputs: every field is required and
 * "absent" is expressed as null rather than an optional key. Types and enums live here; the
 * decision rules (what counts as urgent, which intent wins…) live in the prompt versions so that
 * prompt iterations never change the contract.
 */
export const Ticket = z.object({
  intent: z.enum([
    "order_status",
    "change_order",
    "cancel_order",
    "refund_request",
    "product_question",
    "technical_issue",
    "complaint",
    "appointment",
    "other",
  ]),
  order_id: z.string().nullable(),
  requested_date: isoDate.nullable().describe("YYYY-MM-DD"),
  urgency: z.enum(["low", "normal", "high"]),
  customer_email: email.nullable(),
  language: z.string().regex(/^[a-z]{2}$/).describe("ISO 639-1 code of the message language"),
  refund_amount: z
    .object({ value: z.number(), currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO 4217") })
    .nullable(),
});

export type Ticket = z.infer<typeof Ticket>;
