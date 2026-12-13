import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { z } from "zod";
import { chat, DEFAULT_MAX_OUTPUT_TOKENS, type ChatResult } from "../llm/chat.ts";
import type { ReasoningEffort } from "../config/env.ts";
import type { Provider } from "../llm/provider.ts";
import { DraftError, toTicket, TicketDraft } from "./draft.ts";
import { buildExtractionPrompt, PRODUCTION_PROMPT, type PromptOptions } from "./prompt.ts";
import type { Ticket } from "./ticket.ts";

/**
 * How the output format is enforced:
 * - instructions: the prompt asks for JSON; nothing stops the model emitting anything else
 * - json_object:  the provider guarantees syntactically valid JSON, but not its shape
 * - json_schema:  constrained decoding against the schema (OpenAI strict mode, Ollama grammar)
 */
export const OUTPUT_MODES = ["instructions", "json_object", "json_schema"] as const;
export type OutputMode = (typeof OUTPUT_MODES)[number];

/**
 * Why there is no ticket:
 * - parse, schema: the output is not a usable draft; the model can fix that, so it gets the repair turn
 * - truncated: the output hit the token cap; a retry at the same cap would be cut off again
 * - refused: the model or the provider's content filter declined to answer; retrying will not help
 * - request: the call itself failed (network, timeout); set by callers that catch the exception
 */
export type ParseFailure = { kind: "parse" | "schema" | "truncated" | "refused" | "request"; detail: string };
export type ParseResult = { ticket: Ticket; draft: TicketDraft; failure?: never } | { ticket?: never; draft?: never; failure: ParseFailure };

export interface ExtractionResult {
  ticket?: Ticket;
  /** What the model returned, before dates, amounts and urgency were derived from it. */
  draft?: TicketDraft;
  failure?: ParseFailure;
  raw: string;
  attempts: number;
  costUSD: number;
  latencyMs: number;
}

/**
 * Production reasoning setting. The judgment calls (ignoring instructions planted in the message,
 * not counting "urgent" inside pasted JSON) need the model to think first, on both providers.
 */
export const EXTRACTION_REASONING_EFFORT: ReasoningEffort = "low";

export interface ExtractionOptions {
  /** Reference date (YYYY-MM-DD) that relative dates are resolved against. */
  today: string;
  mode?: OutputMode;
  prompt?: PromptOptions;
  /** Overrides the provider's default for this call. */
  reasoningEffort?: ReasoningEffort;
  /** On invalid output, send the validation error back once and ask for a corrected object. */
  repair?: boolean;
  tag?: string;
}

const { $schema: _, ...DRAFT_JSON_SCHEMA } = z.toJSONSchema(TicketDraft);

function responseFormat(mode: OutputMode) {
  if (mode === "json_object") return { type: "json_object" as const };
  if (mode === "json_schema") return { type: "json_schema" as const, json_schema: { name: "ticket_draft", strict: true, schema: DRAFT_JSON_SCHEMA } };
  return undefined;
}

/**
 * Parses the model's draft and derives the ticket from it. Strict: no stripping of code fences or
 * other leniency. Even with constrained decoding the draft is validated, because providers do not
 * enforce every JSON Schema keyword (Ollama ignores `pattern`, for example). With the customer's
 * `message`, the refund currency is also checked against the symbol written in it.
 */
export function parseTicket(raw: string, today: string, message?: string): ParseResult {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    return { failure: { kind: "parse", detail: (e as Error).message } };
  }
  const draft = TicketDraft.safeParse(json);
  if (!draft.success) return { failure: { kind: "schema", detail: z.prettifyError(draft.error) } };
  try {
    return { ticket: toTicket(draft.data, today, message), draft: draft.data };
  } catch (e) {
    // A draft can be well-formed yet unusable, such as February 30. Anything else is a bug in code,
    // which the model cannot fix, so it is thrown rather than sent back in a repair turn.
    if (e instanceof z.ZodError) return { failure: { kind: "schema", detail: z.prettifyError(e) } };
    if (e instanceof DraftError) return { failure: { kind: "schema", detail: e.message } };
    throw e;
  }
}

/** A response that ended without a complete answer: cut off at the token cap, or refused. */
function stopFailure(r: ChatResult): ParseFailure | null {
  const choice = r.completion.choices[0];
  if (choice?.message.refusal) return { kind: "refused", detail: choice.message.refusal };
  if (choice?.finish_reason === "content_filter") return { kind: "refused", detail: "the provider's content filter stopped the output" };
  if (choice?.finish_reason === "length") {
    const reasoning = r.usage?.completion_tokens_details?.reasoning_tokens;
    return {
      kind: "truncated",
      detail: `the output hit the ${DEFAULT_MAX_OUTPUT_TOKENS}-token cap before it was complete${reasoning ? ` (${reasoning} of those tokens were reasoning)` : ""}`,
    };
  }
  return null;
}

export async function extractTicket(provider: Provider, message: string, options: ExtractionOptions): Promise<ExtractionResult> {
  const { today, mode = "json_schema", prompt = PRODUCTION_PROMPT, reasoningEffort = EXTRACTION_REASONING_EFFORT, repair = true } = options;
  const messages: ChatCompletionMessageParam[] = buildExtractionPrompt(message, prompt);
  const response_format = responseFormat(mode);
  let costUSD = 0;
  let latencyMs = 0;

  for (let attempt = 1; ; attempt++) {
    // The repair attempt gets its own tag, so traces tell the two calls apart.
    const tag = options.tag && attempt > 1 ? `${options.tag}/repair` : options.tag;
    const r = await chat(provider, { messages, reasoning_effort: reasoningEffort, ...(response_format && { response_format }) }, { tag });
    costUSD += r.costUSD ?? 0;
    latencyMs += r.latencyMs;
    const stopped = stopFailure(r);
    if (stopped) return { failure: stopped, raw: r.text, attempts: attempt, costUSD, latencyMs };
    const parsed = parseTicket(r.text, today, message);
    if (parsed.ticket || !repair || attempt === 2) return { ...parsed, raw: r.text, attempts: attempt, costUSD, latencyMs };
    messages.push(
      { role: "assistant", content: r.text },
      { role: "user", content: `That output is invalid (${parsed.failure.kind} error):\n${parsed.failure.detail}\nReturn only the corrected JSON object.` },
    );
  }
}
