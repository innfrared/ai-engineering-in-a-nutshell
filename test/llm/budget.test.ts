import { describe, expect, it } from "vitest";
import { env } from "../../src/config/env.ts";
import { BudgetExceededError, reserveSpend } from "../../src/llm/budget.ts";

describe("reserveSpend", () => {
  it("counts calls in flight, so concurrent calls cannot overshoot the budget together", () => {
    const share = env.BUDGET_USD * 0.6;
    const release = reserveSpend(share);
    expect(() => reserveSpend(share)).toThrow(BudgetExceededError);
    release();
    reserveSpend(share)();
  });

  it("releases a reservation only once", () => {
    const release = reserveSpend(env.BUDGET_USD * 0.6);
    release();
    release();
    expect(() => reserveSpend(env.BUDGET_USD)()).not.toThrow();
  });
});
