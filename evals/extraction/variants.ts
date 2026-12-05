import { PRODUCTION_PROMPT, type PromptOptions } from "../../src/extraction/prompt.ts";

const NONE: PromptOptions = { schema: false, dateContext: false, calendar: false, rules: false, examples: false, isolation: "none" };

/**
 * Cumulative ablation of the extraction prompt: each variant adds one technique to the previous
 * one, ending at the production prompt. Comparing neighbours shows what each technique is worth.
 */
export const PROMPT_VARIANTS = {
  naive: NONE,
  schema: { ...NONE, schema: true },
  grounded: { ...NONE, schema: true, dateContext: true, isolation: "fixed" },
  rules: { ...NONE, schema: true, dateContext: true, isolation: "fixed", rules: true },
  examples: { ...NONE, schema: true, dateContext: true, isolation: "fixed", rules: true, examples: true },
  calendar: { ...NONE, schema: true, dateContext: true, isolation: "fixed", rules: true, examples: true, calendar: true },
  production: PRODUCTION_PROMPT,
} satisfies Record<string, PromptOptions>;

export type PromptVariant = keyof typeof PROMPT_VARIANTS;
export const isPromptVariant = (v: string): v is PromptVariant => v in PROMPT_VARIANTS;
