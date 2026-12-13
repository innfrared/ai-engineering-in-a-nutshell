import { PRODUCTION_PROMPT, type PromptOptions } from "../../src/extraction/prompt.ts";

const NONE: PromptOptions = { schema: false, rules: false, examples: false, reminder: false, isolation: "none" };

/**
 * Cumulative ablation of the extraction prompt: each variant adds one technique to the previous
 * one, ending at the production prompt. Comparing neighbours shows what each technique is worth.
 */
export const PROMPT_VARIANTS = {
  naive: NONE,
  schema: { ...NONE, schema: true },
  fenced: { ...NONE, schema: true, isolation: "fixed" },
  rules: { ...NONE, schema: true, isolation: "fixed", rules: true },
  examples: { ...NONE, schema: true, isolation: "fixed", rules: true, examples: true },
  reminder: { ...NONE, schema: true, isolation: "fixed", rules: true, examples: true, reminder: true },
  production: PRODUCTION_PROMPT,
} satisfies Record<string, PromptOptions>;

export type PromptVariant = keyof typeof PROMPT_VARIANTS;
export const isPromptVariant = (v: string): v is PromptVariant => v in PROMPT_VARIANTS;
