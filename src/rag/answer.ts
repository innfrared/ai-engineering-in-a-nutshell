import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { chat } from "../llm/chat.ts";
import type { Provider } from "../llm/provider.ts";
import { retryFeedback, type AnswerCheck } from "../security/answer-verifier.ts";
import { checkOutput, type OutputPolicy } from "../security/output-guard.ts";
import { questionWithSources, ragSystemPrompt } from "./prompt.ts";
import { DEFAULT_RETRIEVAL, type Retrieve, type RetrievalOptions } from "./retriever.ts";
import { extractCitations, sourcesAsEvidence, toSources, type Citations, type Source } from "./sources.ts";

export const UNVERIFIED_DOCS_ANSWER = "I couldn't produce an answer I can verify against the documentation. Please try rephrasing the question.";

export interface Answer {
  answer: string;
  sources: Source[];
  citations: Citations;
  searchQueries: string[];
  verification: { ok: boolean; problem: string | null; attempts: number } | null;
  modelCalls: number;
  costUSD: number;
  latencyMs: number;
}

export interface AnswerDependencies {
  retrieve: Retrieve;
  provider: Provider;
  baseUrl: string;
  /** What the documents are about, named in the system prompt. */
  topic: string;
  check?: AnswerCheck;
  outputPolicy?: OutputPolicy;
}

/**
 * Answers a single question from the documents with no conversation or memory, for the MCP
 * ask_question tool and the LangChain comparison: retrieve, answer from the numbered sources,
 * verify, and check the citations.
 *
 * Before an answer is returned it passes the output policy, which by default only allows links to
 * the documentation site, and the answer check when one is configured. A rejected answer goes back
 * to the model once with the reason; a second rejection returns UNVERIFIED_DOCS_ANSWER instead.
 * `verification` is null when no check ran; `modelCalls` counts answer attempts, not the check.
 */
export async function answerQuestion(deps: AnswerDependencies, question: string, options: RetrievalOptions = DEFAULT_RETRIEVAL): Promise<Answer> {
  const started = performance.now();
  const retrieval = await deps.retrieve(question, [], options);
  const sources = toSources(retrieval.hits, deps.baseUrl);
  const policy = deps.outputPolicy ?? { secrets: [], allowedHosts: [new URL(deps.baseUrl).hostname] };
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: ragSystemPrompt(deps.topic) },
    { role: "user", content: questionWithSources(question, sources) },
  ];
  let costUSD = retrieval.costUSD;
  let verification: Answer["verification"] = null;
  let modelCalls = 0;
  let answer = "";

  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await chat(deps.provider, { messages }, { tag: "rag.answer" });
    costUSD += r.costUSD ?? 0;
    modelCalls++;
    answer = r.text;
    const blocked = checkOutput(answer, policy);
    const v = blocked
      ? { ok: false, problem: `Remove this from the answer: ${blocked}.`, costUSD: 0 }
      : deps.check
        ? await deps.check({ question, evidence: sourcesAsEvidence(sources), answer })
        : null;
    if (!v) break;
    costUSD += v.costUSD;
    verification = { ok: v.ok, problem: v.problem, attempts: attempt };
    if (v.ok) break;
    if (attempt === 2) answer = UNVERIFIED_DOCS_ANSWER;
    else messages.push({ role: "assistant", content: answer }, { role: "user", content: retryFeedback(v.problem) });
  }

  return {
    answer,
    sources,
    citations: extractCitations(answer, sources),
    searchQueries: retrieval.queries,
    verification,
    modelCalls,
    costUSD,
    latencyMs: performance.now() - started,
  };
}
