import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { z } from "zod";
import { chat } from "../llm/chat.ts";
import type { Provider } from "../llm/provider.ts";
import { buildExtractionPrompt, PRODUCTION_PROMPT, type PromptOptions } from "./prompt.ts";
import { Ticket } from "./ticket.ts";

/**
 * How the output format is enforced:
 * - instructions: the prompt asks for JSON; nothing stops the model emitting anything else
 * - json_object:  the provider guarantees syntactically valid JSON, but not its shape
 * - json_schema:  constrained decoding against the schema (OpenAI strict mode, Ollama grammar)
 */
export const OUTPUT_MODES = ["instructions", "json_object", "json_schema"] as const;
export type OutputMode = (typeof OUTPUT_MODES)[number];

export type ParseFailure = { kind: "parse" | "schema"; detail: string };
export type ParseResult = { ticket: Ticket; failure?: never } | { ticket?: never; failure: ParseFailure };

export interface ExtractionResult {
  ticket?: Ticket;
  failure?: ParseFailure;
  raw: string;
  attempts: number;
  costUSD: number;
  latencyMs: number;
}

export interface ExtractionOptions {
  /** Reference date (YYYY-MM-DD) for resolving relative dates. */
  today: string;
  mode?: OutputMode;
  prompt?: PromptOptions;
  /** On invalid output, send the validation error back once and ask for a corrected object. */
  repair?: boolean;
  tag?: string;
}

const { $schema: _, ...TICKET_JSON_SCHEMA } = z.toJSONSchema(Ticket);

function responseFormat(mode: OutputMode) {
  if (mode === "json_object") return { type: "json_object" as const };
  if (mode === "json_schema") return { type: "json_schema" as const, json_schema: { name: "ticket", strict: true, schema: TICKET_JSON_SCHEMA } };
  return undefined;
}

/**
 * Strict parsing: no stripping of code fences or other leniency. Even with constrained decoding
 * the result is validated, because providers do not enforce every JSON Schema keyword (Ollama
 * ignores `pattern`, for example).
 */
export function parseTicket(raw: string): ParseResult {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    return { failure: { kind: "parse", detail: (e as Error).message } };
  }
  const result = Ticket.safeParse(json);
  return result.success ? { ticket: result.data } : { failure: { kind: "schema", detail: z.prettifyError(result.error) } };
}

export async function extractTicket(provider: Provider, message: string, options: ExtractionOptions): Promise<ExtractionResult> {
  const { today, mode = "json_schema", prompt = PRODUCTION_PROMPT, repair = true } = options;
  const messages: ChatCompletionMessageParam[] = buildExtractionPrompt(message, today, prompt);
  const response_format = responseFormat(mode);
  let costUSD = 0;
  let latencyMs = 0;

  for (let attempt = 1; ; attempt++) {
    const r = await chat(provider, { messages, ...(response_format && { response_format }) }, { tag: options.tag });
    costUSD += r.costUSD ?? 0;
    latencyMs += r.latencyMs;
    const parsed = parseTicket(r.text);
    if (parsed.ticket || !repair || attempt === 2) return { ...parsed, raw: r.text, attempts: attempt, costUSD, latencyMs };
    messages.push(
      { role: "assistant", content: r.text },
      { role: "user", content: `That output is invalid (${parsed.failure.kind} error):\n${parsed.failure.detail}\nReturn only the corrected JSON object.` },
    );
  }
}
