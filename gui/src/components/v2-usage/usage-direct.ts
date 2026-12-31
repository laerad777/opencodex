import type { ExternalDirectReport, ExternalDirectTotals, ExternalDirectUsage, ExternalDirectWindow } from "../../../../src/usage/external-direct";
import type { UsageTimeWindow } from "../../usage-time-range";
import { isoDate, type Range, type UsageDay, type UsageResponse } from "./usage-model";

/** Which ledger the report counts: the proxy's own, usage recorded outside it, or both. */
export type UsageOrigin = "all" | "ocx" | "direct";

export const OCX_SOURCE = "ocx";
const EARLIEST_DIRECT_DAY = "2020-01-01";

export interface EmptyDirectWindow extends ExternalDirectWindow {
  /** Custom ranges that end before the aggregator's earliest day fetch nothing. */
  empty: true;
}

/**
 * The aggregator buckets by UTC day while the proxy reports local days. Both reports use the same
 * date labels, so a day lines up by name and the totals match the bars under them.
 */
export function directUsageWindow(
  range: Range,
  custom: UsageTimeWindow | null,
  now = new Date(),
): ExternalDirectWindow | EmptyDirectWindow {
  if (custom) {
    const since = isoDate(new Date(custom.since));
    const until = isoDate(new Date(custom.until));
    if (until < EARLIEST_DIRECT_DAY) return { since, until, empty: true };
    return {
      since: since < EARLIEST_DIRECT_DAY ? EARLIEST_DIRECT_DAY : since,
      until,
    };
  }
  const start = new Date(now);
  start.setDate(start.getDate() - (range === "7d" ? 6 : 29));
  return { since: range === "all" ? EARLIEST_DIRECT_DAY : isoDate(start), until: isoDate(now) };
}

export function isEmptyDirectWindow(window: ExternalDirectWindow | EmptyDirectWindow): window is EmptyDirectWindow {
  return "empty" in window && window.empty === true;
}

function directDays(direct: ExternalDirectReport): UsageDay[] {
  return direct.days.map(day => ({
    date: day.date, requests: day.requests, measuredRequests: day.requests, totalTokens: day.totalTokens,
    models: day.sources.map(source => ({
      provider: "direct", model: source.source, requests: source.requests,
      attemptCount: source.requests, measuredAttempts: source.requests, totalTokens: source.totalTokens,
    })),
  }));
}

export interface UsageSourceRow {
  source: string;
  requests: number | string;
  totalTokens: number | string;
  costUsd: number | null;
  /** True when a combined USD sum overflowed IEEE floats. */
  costOverflow?: boolean;
}

export interface UsageOriginModel extends UsageSourceRow {
  provider: string;
  model: string;
  costBasis: string | null;
  /** Token split of a direct row; the proxy counts cache reads inside its input, so it has none here. */
  direct?: ExternalDirectTotals;
}

export interface UsageOriginReport {
  requests: number | string;
  totalTokens: number | string;
  days: UsageDay[];
  sources: UsageSourceRow[];
  models: UsageOriginModel[];
}

function addExact(a: number, b: number): number | string {
  if (Number.isInteger(a) && Number.isInteger(b)) {
    const sum = BigInt(a) + BigInt(b);
    return sum <= BigInt(Number.MAX_SAFE_INTEGER) && sum >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(sum)
      : sum.toString();
  }
  const sum = a + b;
  if (!Number.isFinite(sum)) throw new RangeError("usage count overflow");
  return sum;
}

function withExactDayTotals(day: UsageDay, addRequests: number, addTokens: number): UsageDay {
  const requests = addExact(day.requests, addRequests);
  const totalTokens = addExact(day.totalTokens, addTokens);
  if (typeof requests === "string" || typeof totalTokens === "string") {
    // Day charts still need numeric fields; overflowed combined days keep the larger exact side
    // and leave the exact All totals on the cards.
    return {
      ...day,
      requests: typeof requests === "number" ? requests : day.requests,
      totalTokens: typeof totalTokens === "number" ? totalTokens : day.totalTokens,
      ...(day.measuredRequests === undefined ? {} : {
        measuredRequests: typeof requests === "number" ? requests : day.measuredRequests,
      }),
    };
  }
  return {
    ...day,
    requests,
    totalTokens,
    ...(day.measuredRequests === undefined ? {} : { measuredRequests: requests }),
  };
}

/** Direct usage alone, or added to the proxy's own report when `ocx` is given. */
export function usageOriginReport(direct: ExternalDirectReport, ocx: UsageResponse | null): UsageOriginReport {
  const days = new Map((ocx?.days ?? []).map(day => [day.date, day]));
  for (const day of directDays(direct)) {
    const own = days.get(day.date);
    days.set(day.date, own ? {
      ...withExactDayTotals(own, day.requests, day.totalTokens),
      models: [...own.models, ...day.models].sort((a, b) => b.totalTokens - a.totalTokens),
    } : day);
  }
  const sources = direct.sources.map(row => ({
    source: row.source, requests: row.requests, totalTokens: row.totalTokens, costUsd: row.directRefCostUsd,
  }));
  const models: UsageOriginModel[] = direct.models.map(row => ({
    source: row.source, provider: row.provider, model: row.model, requests: row.requests,
    totalTokens: row.totalTokens, costUsd: row.directRefCostUsd, costBasis: row.costBasis, direct: row,
  }));
  if (ocx) {
    sources.push({
      source: OCX_SOURCE, requests: ocx.summary.requests, totalTokens: ocx.summary.totalTokens,
      costUsd: ocx.summary.estimatedCostUsd ?? null,
    });
    for (const row of ocx.models) {
      models.push({
        source: OCX_SOURCE, provider: row.provider, model: row.model, requests: row.requests,
        totalTokens: row.totalTokens, costUsd: row.estimatedCostUsd ?? null, costBasis: null,
      });
    }
  }
  return {
    requests: addExact(direct.totals.requests, ocx?.summary.requests ?? 0),
    totalTokens: addExact(direct.totals.totalTokens, ocx?.summary.totalTokens ?? 0),
    days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
    sources: sources.sort((a, b) => Number(b.totalTokens) - Number(a.totalTokens)),
    models: models.sort((a, b) => Number(b.totalTokens) - Number(a.totalTokens)),
  };
}

/** Exact integer display for All-scope cards that may exceed Number.MAX_SAFE_INTEGER. */
export function formatExactCount(value: number | string, locale: string): string {
  if (typeof value === "string") return new Intl.NumberFormat(locale).format(BigInt(value));
  if (Number.isInteger(value)) {
    return Number.isSafeInteger(value)
      ? new Intl.NumberFormat(locale).format(value)
      : new Intl.NumberFormat(locale).format(BigInt(value));
  }
  return new Intl.NumberFormat(locale).format(value);
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function validTotals(row: Record<string, unknown>): boolean {
  return ["requests", "inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "thinkingTokens", "totalTokens"].every(field => count(row[field]))
    && (row.directRefCostUsd === null || (typeof row.directRefCostUsd === "number" && Number.isFinite(row.directRefCostUsd) && row.directRefCostUsd >= 0));
}

function validRows(value: unknown, names: string[], extra: (row: Record<string, unknown>) => boolean = () => true): boolean {
  return Array.isArray(value) && value.every(row => record(row) && validTotals(row) && names.every(name => typeof row[name] === "string") && extra(row));
}

export function isExternalDirectUsage(value: unknown): value is ExternalDirectUsage {
  if (!record(value)) return false;
  if (value.status === "disabled") return true;
  if (value.status === "unavailable") return typeof value.reason === "string";
  return value.status === "ok" && record(value.window) && typeof value.window.since === "string" && typeof value.window.until === "string"
    && record(value.totals) && validTotals(value.totals) && record(value.reconciled) && record(value.dedupSummary)
    && Array.isArray(value.ignoredSources) && value.ignoredSources.every(source => typeof source === "string")
    && validRows(value.sources, ["source"]) && validRows(value.nodes, ["node"])
    && validRows(value.models, ["source", "provider", "model"])
    && validRows(value.days, ["date"], day => validRows(day.sources, ["source"]));
}
