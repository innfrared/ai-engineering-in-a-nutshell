import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { z } from "zod";
import type { Provider } from "../lib/config.ts";
import { chat } from "../lib/llm.ts";
import { PROMPTS, type PromptVersion } from "./prompts.ts";
import { Ticket } from "./schema.ts";

/**
 * How the output format is enforced:
 *  - prompt:      instructions only; the model may emit anything
 *  - json_object: provider guarantees syntactically valid JSON, not its shape
 *  - json_schema: constrained decoding against the schema (OpenAI strict mode / Ollama grammar)
 */
export const MODES = ["prompt", "json_object", "json_schema"] as const;
export type Mode = (typeof MODES)[number];

export type Failure = { kind: "parse" | "schema"; detail: string };

export interface ExtractResult {
  ticket?: Ticket;
  failure?: Failure;
  raw: string;
  attempts: number;
  costUSD: number;
  latencyMs: number;
}

const { $schema: _, ...TICKET_JSON_SCHEMA } = z.toJSONSchema(Ticket);

function responseFormat(mode: Mode) {
  if (mode === "json_object") return { type: "json_object" as const };
  if (mode === "json_schema") return { type: "json_schema" as const, json_schema: { name: "ticket", strict: true, schema: TICKET_JSON_SCHEMA } };
  return undefined;
}

/** Strict validation: no fence stripping or other leniency, so failures are counted honestly. */
export function validate(raw: string): { ticket: Ticket; failure?: never } | { ticket?: never; failure: Failure } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    return { failure: { kind: "parse", detail: (e as Error).message } };
  }
  const r = Ticket.safeParse(json);
  return r.success ? { ticket: r.data } : { failure: { kind: "schema", detail: z.prettifyError(r.error) } };
}

export async function extract(
  p: Provider,
  message: string,
  opts: { version: PromptVersion; mode: Mode; referenceDate: string; repair?: boolean; tag?: string },
): Promise<ExtractResult> {
  const messages: ChatCompletionMessageParam[] = PROMPTS[opts.version](message, opts.referenceDate);
  const response_format = responseFormat(opts.mode);
  let costUSD = 0;
  let latencyMs = 0;

  // One attempt, plus a single repair turn (feeding the validation error back) when enabled.
  for (let attempt = 1; ; attempt++) {
    const r = await chat(p, { messages, ...(response_format && { response_format }) }, { tag: opts.tag });
    costUSD += r.costUSD ?? 0;
    latencyMs += r.latencyMs;
    const v = validate(r.text);
    if (v.ticket || !opts.repair || attempt === 2) return { ...v, raw: r.text, attempts: attempt, costUSD, latencyMs };
    messages.push(
      { role: "assistant", content: r.text },
      { role: "user", content: `That output is invalid (${v.failure.kind} error):\n${v.failure.detail}\nReturn only the corrected JSON object.` },
    );
  }
}

/** Field names whose extracted value differs from the gold label. */
export function diffFields(got: Ticket, gold: Ticket): (keyof Ticket)[] {
  const norm = (t: Ticket) => ({ ...t, customer_email: t.customer_email?.toLowerCase() ?? null });
  const a = norm(got);
  const b = norm(gold);
  return (Object.keys(b) as (keyof Ticket)[]).filter((k) => {
    if (k === "refund_amount" && a.refund_amount && b.refund_amount) {
      return Math.abs(a.refund_amount.value - b.refund_amount.value) > 1e-6 || a.refund_amount.currency !== b.refund_amount.currency;
    }
    return JSON.stringify(a[k]) !== JSON.stringify(b[k]);
  });
}
