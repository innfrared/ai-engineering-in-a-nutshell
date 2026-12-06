import { ChatOpenAI } from "@langchain/openai";
import { env } from "../config/env.ts";
import type { Provider } from "../llm/provider.ts";

/**
 * A LangChain chat model for the same endpoint, model and sampling settings as a Provider, so the
 * LangChain and hand-written pipelines run on identical models.
 */
export function chatModel(provider: Provider, options: { streaming?: boolean } = {}): ChatOpenAI {
  return new ChatOpenAI({
    model: provider.model,
    apiKey: provider.local ? "ollama" : env.OPENAI_API_KEY,
    configuration: { baseURL: provider.local ? env.OLLAMA_BASE_URL : env.OPENAI_BASE_URL },
    ...(provider.reasoningEffort && { reasoning: { effort: provider.reasoningEffort } }),
    ...(provider.temperature !== undefined && { temperature: provider.temperature }),
    streaming: options.streaming ?? false,
    streamUsage: true,
    maxRetries: provider.local ? 0 : 2,
  });
}
