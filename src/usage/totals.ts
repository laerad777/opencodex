import type { OcxUsage } from "../types";

/** A valid total-only observation: a non-negative safe integer with no input/output breakdown. */
export function isValidTotalOnlyTokens(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function clampFiniteTokens(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function validExplicitTotal(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Canonical display total: `inputTokens` is already INCLUSIVE of cache read/write, so the total is
 * simply input+output.
 */
export function usageDisplayTotalTokens(usage: OcxUsage | undefined, storedTotal?: number): number | undefined {
  if (!usage) return isValidTotalOnlyTokens(storedTotal) ? storedTotal : undefined;
  const rawBase = clampFiniteTokens(usage.inputTokens) + clampFiniteTokens(usage.outputTokens);
  const baseTotal = Number.isFinite(rawBase) ? rawBase : Number.MAX_VALUE;
  const explicitTotal = validExplicitTotal(usage.totalTokens) ?? validExplicitTotal(storedTotal);
  return explicitTotal !== undefined ? Math.max(explicitTotal, baseTotal) : baseTotal;
}
