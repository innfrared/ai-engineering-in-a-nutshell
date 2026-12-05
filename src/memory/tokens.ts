import { countTokens } from "gpt-tokenizer/encoding/o200k_base";

export interface PromptMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/**
 * Chat formatting overhead per message and per reply, from OpenAI's published counting method.
 * Counts use o200k_base (the gpt-4o/gpt-5 tokenizer). For other models, such as qwen3 on Ollama,
 * it is an estimate; the provider's reported usage is logged next to it for comparison.
 */
const TOKENS_PER_MESSAGE = 4;
const TOKENS_PER_REPLY = 3;

export const countTextTokens = (text: string): number => countTokens(text);

export const countPromptTokens = (messages: readonly PromptMessage[]): number =>
  messages.reduce((sum, m) => sum + TOKENS_PER_MESSAGE + countTokens(m.content), TOKENS_PER_REPLY);
