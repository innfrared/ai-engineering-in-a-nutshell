import { z } from "zod";
import { chat } from "../llm/chat.ts";
import type { Provider } from "../llm/provider.ts";
import type { Fact } from "./types.ts";

/**
 * Changes to the long-term profile proposed for one user message. Keys are stable snake_case
 * names, so a later statement ("I moved to Lyon") replaces the earlier value instead of adding a
 * contradicting fact.
 */
export const FactUpdate = z.object({
  upsert: z.array(z.object({ key: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/), value: z.string().min(1).max(200) })).max(10),
  remove: z.array(z.string()).max(10),
});
export type FactUpdate = z.infer<typeof FactUpdate>;

const { $schema: _, ...FACT_UPDATE_SCHEMA } = z.toJSONSchema(FactUpdate);

/**
 * The storage policy. Long-term memory is only for what stays true and what the user said about
 * themselves; everything else belongs to the session, which expires.
 */
const EXTRACTION_POLICY = `You maintain a small long-term profile of a user: facts that will still be true and useful in future, unrelated conversations.

Store a fact only if the user stated it about themselves in this message and it is durable: name, home city, language, profession, dietary restrictions they declare, stable preferences and dislikes, long-running goals or projects.
Do not store:
- anything only relevant to the current task or a single trip, booking or date (put nothing for "this weekend" or "my flight on May 3")
- guesses or inferences the user did not state
- information about other people
- passwords, payment details, ID numbers or other secrets
- health, religion, sexuality, political views or other sensitive categories, unless the user explicitly asks you to remember them

Reuse an existing key when the user updates a fact. Put a key in "remove" when the user says it is no longer true or asks you to forget it.
Most messages contain nothing worth storing: then return empty lists.`;

export interface FactExtraction {
  update: FactUpdate;
  costUSD: number;
  latencyMs: number;
  /** Set when the model's output did not match the schema; the update is then empty. */
  invalid?: string;
}

/** Proposes profile changes from the user's own words. Assistant replies are never used as a source. */
export async function extractFactUpdate(provider: Provider, message: string, existing: Fact[], tag: string): Promise<FactExtraction> {
  const known = existing.length ? existing.map((f) => `${f.key}: ${f.value}`).join("\n") : "(none)";
  const r = await chat(
    provider,
    {
      messages: [
        { role: "system", content: EXTRACTION_POLICY },
        { role: "user", content: `Current profile:\n${known}\n\nUser message:\n${message}` },
      ],
      response_format: { type: "json_schema", json_schema: { name: "fact_update", strict: true, schema: FACT_UPDATE_SCHEMA } },
    },
    { tag },
  );
  const empty = { upsert: [], remove: [] };
  let parsed;
  try {
    parsed = FactUpdate.safeParse(JSON.parse(r.text));
  } catch (e) {
    return { update: empty, costUSD: r.costUSD ?? 0, latencyMs: r.latencyMs, invalid: (e as Error).message };
  }
  return parsed.success
    ? { update: parsed.data, costUSD: r.costUSD ?? 0, latencyMs: r.latencyMs }
    : { update: empty, costUSD: r.costUSD ?? 0, latencyMs: r.latencyMs, invalid: z.prettifyError(parsed.error) };
}

export function toFacts(update: FactUpdate, sessionId: string, now: Date): Fact[] {
  return update.upsert.map((f) => ({ ...f, updatedAt: now.toISOString(), sessionId }));
}

/**
 * How facts are presented to the model: as background that the current message overrides,
 * dated so the model can judge staleness.
 */
export function renderFacts(facts: Fact[]): string {
  const lines = facts.map((f) => `- ${f.key.replaceAll("_", " ")}: ${f.value} (noted ${f.updatedAt.slice(0, 10)})`);
  return `Facts the user shared in earlier conversations. Use them only when relevant to the request; if the current message says otherwise, the current message wins. Do not list them back unless asked.\n${lines.join("\n")}`;
}
