import { chat } from "../../src/llm/chat.ts";
import type { Provider } from "../../src/llm/provider.ts";

/**
 * The label check: a judge reads a retrieved page that is not among a question's expected pages
 * and says whether it answers the question. Labels written by hand miss pages, and a missed page
 * counts against retrieval and against "cites only expected pages". Verdicts are advice; labels are
 * changed by hand in the dataset after review.
 */

export interface LabelVerdict {
  question: string;
  doc: string;
  verdict: "relevant" | "partly";
  reason: string;
}

export interface LabelCheck {
  date?: string;
  judge: string;
  checked: number;
  /** Pages the judge could not be asked about (errors after retries). */
  failed?: number;
  failedReason?: string;
  verdicts: LabelVerdict[];
  hostedSpendUSD?: number;
}

const SYSTEM =
  'You judge search results for a documentation assistant. Given a user question (with the conversation before it, if any) and an excerpt from one documentation page, decide whether that page answers the question. "relevant": a user with this question would want this page as a main source of the answer. "partly": related or useful background, but not what they asked. "no": not about it. Reply as JSON.';

const SCHEMA = {
  type: "object",
  properties: { verdict: { type: "string", enum: ["relevant", "partly", "no"] }, reason: { type: "string" } },
  required: ["verdict", "reason"],
  additionalProperties: false,
};

/** One verdict, retried on errors so a network blip does not lose it; "error" after three tries. */
export async function judgePage(
  judge: Provider,
  item: { question: string; history?: string[]; doc: string; title: string; excerpt: string },
  tag: string,
): Promise<{ verdict: "relevant" | "partly" | "no" | "error"; reason: string }> {
  const conversation = item.history?.length ? `<earlier_questions>\n${item.history.join("\n")}\n</earlier_questions>\n` : "";
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await chat(
        judge,
        {
          messages: [
            { role: "system", content: SYSTEM },
            { role: "user", content: `${conversation}<question>${item.question}</question>\n<page>${item.doc} — ${item.title}</page>\n<excerpt>\n${item.excerpt.slice(0, 1500)}\n</excerpt>` },
          ],
          response_format: { type: "json_schema", json_schema: { name: "verdict", strict: true, schema: SCHEMA } },
        },
        { tag },
      );
      return JSON.parse(r.text) as { verdict: "relevant" | "partly" | "no"; reason: string };
    } catch (e) {
      if (attempt === 3) return { verdict: "error", reason: (e as Error).message };
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
}
