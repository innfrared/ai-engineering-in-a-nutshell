import { env } from "../config/env.ts";

export class BudgetExceededError extends Error {}

let spentUSD = 0;

/** Hard stop for paid calls within one process, so a runaway loop or eval cannot overspend. */
export function assertWithinBudget(): void {
  if (spentUSD >= env.BUDGET_USD) {
    throw new BudgetExceededError(`Budget of $${env.BUDGET_USD} reached ($${spentUSD.toFixed(4)} spent)`);
  }
}

let reservedUSD = 0;

/**
 * Reserves a paid call's worst-case cost before it starts and returns the function that releases
 * the reservation. Calls in flight see each other's reservations, so several concurrent calls
 * cannot all pass the check and then overshoot together. Record the real cost with recordSpend
 * once it is known.
 */
export function reserveSpend(maxUSD: number): () => void {
  if (spentUSD >= env.BUDGET_USD || spentUSD + reservedUSD + maxUSD > env.BUDGET_USD) {
    throw new BudgetExceededError(
      `Budget of $${env.BUDGET_USD} would be exceeded: $${spentUSD.toFixed(4)} spent, $${reservedUSD.toFixed(4)} reserved by calls in flight, up to $${maxUSD.toFixed(4)} for this call`,
    );
  }
  reservedUSD += maxUSD;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    reservedUSD -= maxUSD;
  };
}

export function recordSpend(usd: number): void {
  spentUSD += usd;
}

export const totalSpend = (): number => spentUSD;
