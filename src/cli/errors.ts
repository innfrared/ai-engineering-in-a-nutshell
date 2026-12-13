import { APIError } from "openai";
import { BudgetExceededError } from "../llm/budget.ts";

/** Prints a one-line explanation instead of a stack trace for errors a user can act on, then exits. */
export function exitWithFriendlyError(error: unknown): never {
  if (error instanceof APIError) {
    const hint =
      error.code === "credit_balance_exhausted" || error.code === "insufficient_quota"
        ? "Add credits at https://platform.openai.com/settings/organization/billing, or use --provider local."
        : error.status === 401
          ? "Check OPENAI_API_KEY in .env."
          : error.status === 429
            ? "Rate limited; wait a moment and retry."
            : "";
    console.error(`\nAPI error ${error.status ?? ""}: ${error.message}${hint ? `\n${hint}` : ""}`);
  } else if (error instanceof BudgetExceededError) {
    console.error(`\n${error.message}. Raise BUDGET_USD in .env if this is intended.`);
  } else if (error instanceof Error && /ECONNREFUSED|fetch failed|Connection error/i.test(error.message)) {
    console.error("\nCould not reach the model. For --provider local, make sure Ollama is running (ollama serve).");
  } else {
    throw error;
  }
  process.exit(1);
}
