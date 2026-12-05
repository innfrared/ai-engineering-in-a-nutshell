import { env } from "../config/env.ts";

export class BudgetExceededError extends Error {}

let spentUSD = 0;

/** Hard stop for paid calls within one process, so a runaway loop or eval cannot overspend. */
export function assertWithinBudget(): void {
  if (spentUSD >= env.BUDGET_USD) {
    throw new BudgetExceededError(`Budget of $${env.BUDGET_USD} reached ($${spentUSD.toFixed(4)} spent)`);
  }
}

export function recordSpend(usd: number): void {
  spentUSD += usd;
}

export const totalSpend = (): number => spentUSD;
