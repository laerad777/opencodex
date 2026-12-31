/** Usage recorded outside the proxy, recomputed from an external aggregator's non-OCX rows only. */
export interface ExternalDirectTotals {
  requests: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** Diagnostic subset of outputTokens; never part of totalTokens on its own. */
  thinkingTokens: number;
  totalTokens: number;
  /** Reference estimate, never an OCX cost; null when no counted row carried one. */
  directRefCostUsd: number | null;
}

type ExternalDirectSource = ExternalDirectTotals & { source: string };
type ExternalDirectDay = ExternalDirectTotals & { date: string; sources: ExternalDirectSource[] };
type ExternalDirectNode = ExternalDirectTotals & { node: string; status: string | null; lastSeenAt: string | null };
type ExternalDirectModel = ExternalDirectSource & { provider: string; model: string; costBasis: string | null };

export interface ExternalDirectWindow { since: string; until: string }

export interface ExternalDirectReport {
  status: "ok";
  /** Inclusive UTC calendar days the aggregator reported on. */
  window: ExternalDirectWindow;
  lastSyncedAt: string | null;
  totals: ExternalDirectTotals;
  days: ExternalDirectDay[];
  sources: ExternalDirectSource[];
  nodes: ExternalDirectNode[];
  models: ExternalDirectModel[];
  /** Whether each breakdown adds up to `totals`. */
  reconciled: { days: boolean; nodes: boolean; models: boolean };
  /** Sources left out because they are neither OCX nor a recognized `*-direct` source. */
  ignoredSources: string[];
  dedupSummary: {
    skippedOcxOmpRecords: number | null;
    skippedOcxCodexFiles: number | null;
    doubleCountGuard: string | null;
  };
}

export type ExternalDirectUnavailableReason =
  | "invalid_config" | "unreachable" | "timeout" | "redirect" | "http_status" | "too_large" | "invalid_payload";

export type ExternalDirectUsage =
  | ExternalDirectReport
  | { status: "disabled" }
  | { status: "unavailable"; reason: ExternalDirectUnavailableReason };

export class ExternalUsagePayloadError extends Error {}

type Row = Record<string, unknown>;

const OCX_NODE = "oracle-ocx";
const OCX_SOURCE_RE = /(?:^|[^a-z0-9])ocx(?:[^a-z0-9]|$)/;
const DIRECT_SOURCE_RE = /^[a-z0-9][a-z0-9._-]*-direct$/;

export function isCivilDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(at.getTime()) && at.toISOString().startsWith(value);
}

function invalid(what: string): never {
  throw new ExternalUsagePayloadError(`invalid external usage ${what}`);
}

function record(value: unknown, what: string): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(what);
  return value as Row;
}

function rows(value: unknown, what: string): Row[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) invalid(what);
  return value.map(row => record(row, what));
}

function name(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "") invalid(what);
  return value.trim();
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function instant(value: unknown): string | null {
  const at = typeof value === "string" ? new Date(value) : null;
  return at && Number.isFinite(at.getTime()) ? at.toISOString() : null;
}

function count(row: Row, field: string): number | null {
  const value = row[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid(field);
  return value;
}

function usd(row: Row, field: string): number | null {
  const value = row[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) invalid(field);
  return value;
}

function emptyTotals(): ExternalDirectTotals {
  return {
    requests: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
    thinkingTokens: 0, totalTokens: 0, directRefCostUsd: null,
  };
}

function rowTotals(row: Row): ExternalDirectTotals {
  const parts = ["input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens"].map(field => count(row, field));
  const [input, cacheRead, cacheWrite, output] = parts.map(part => part ?? 0) as [number, number, number, number];
  const stated = count(row, "total_tokens") ?? 0;
  const summed = input + cacheRead + cacheWrite + output;
  // The stated total only fills in for a missing component; it can otherwise hide a doubled thinking count.
  const totalTokens = parts.includes(null) ? Math.max(stated, summed) : summed;
  if (!Number.isSafeInteger(totalTokens)) invalid("total_tokens");
  return {
    requests: count(row, "requests") ?? 0,
    inputTokens: input,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    thinkingTokens: count(row, "thinking_tokens") ?? 0,
    totalTokens,
    directRefCostUsd: usd(row, "direct_ref_cost_usd"),
  };
}

function addTotals(into: ExternalDirectTotals, from: ExternalDirectTotals): void {
  for (const field of ["requests", "inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "thinkingTokens", "totalTokens"] as const) {
    into[field] += from[field];
    if (!Number.isSafeInteger(into[field])) invalid(field);
  }
  if (from.directRefCostUsd !== null) into.directRefCostUsd = (into.directRefCostUsd ?? 0) + from.directRefCostUsd;
}

function sumTotals(items: Iterable<ExternalDirectTotals>): ExternalDirectTotals {
  const total = emptyTotals();
  for (const item of items) addTotals(total, item);
  return total;
}

function isOcxNode(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === OCX_NODE;
}

/** Admits direct sources and remembers the ones it could not classify. */
class SourceFilter {
  readonly ignored = new Set<string>();

  direct(value: unknown): string | null {
    const source = name(value, "source").toLowerCase();
    if (OCX_SOURCE_RE.test(source)) return null;
    if (DIRECT_SOURCE_RE.test(source)) return source;
    this.ignored.add(source);
    return null;
  }

  directRow(row: Row): string | null {
    return isOcxNode(row.node) ? null : this.direct(row.source);
  }
}

function mergeBySource(items: Iterable<ExternalDirectSource>): ExternalDirectSource[] {
  const merged = new Map<string, ExternalDirectSource>();
  for (const item of items) {
    const row = merged.get(item.source) ?? { source: item.source, ...emptyTotals() };
    addTotals(row, item);
    merged.set(item.source, row);
  }
  return [...merged.values()].sort((a, b) => b.totalTokens - a.totalTokens || a.source.localeCompare(b.source));
}

function sourceMap(value: unknown, filter: SourceFilter): ExternalDirectSource[] {
  const kept: ExternalDirectSource[] = [];
  for (const [key, entry] of Object.entries(record(value, "sources"))) {
    const source = filter.direct(key);
    if (source) kept.push({ source, ...rowTotals(record(entry, "sources")) });
  }
  return mergeBySource(kept);
}

function readDays(series: Row[], window: ExternalDirectWindow, filter: SourceFilter): ExternalDirectDay[] {
  const days = new Map<string, ExternalDirectDay>();
  for (const entry of series) {
    const date = entry.period;
    if (!isCivilDate(date) || date < window.since || date > window.until || days.has(date)) invalid("series");
    const sources = sourceMap(entry.sources ?? {}, filter);
    days.set(date, { date, ...sumTotals(sources), sources });
  }
  const ordered = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
  const first = ordered.findIndex(day => day.requests > 0 || day.totalTokens > 0);
  return first < 0 ? [] : ordered.slice(first);
}

function readModels(models: Row[], filter: SourceFilter): ExternalDirectModel[] {
  const merged = new Map<string, ExternalDirectModel>();
  for (const row of models) {
    const source = filter.directRow(row);
    if (!source) continue;
    const provider = name(row.provider, "provider");
    const model = name(row.model, "model");
    const costBasis = optionalText(row.cost_basis);
    const key = JSON.stringify([source, provider, model, costBasis]);
    const item = merged.get(key) ?? { source, provider, model, costBasis, ...emptyTotals() };
    addTotals(item, rowTotals(row));
    merged.set(key, item);
  }
  return [...merged.values()].sort((a, b) => b.totalTokens - a.totalTokens);
}

/** Null drops the node: it is OCX itself, or its rows cannot be separated from OCX. */
function nodeTotals(row: Row, filter: SourceFilter): ExternalDirectTotals | null {
  if (isOcxNode(row.node)) return null;
  if (row.source !== undefined && row.source !== null) return filter.direct(row.source) ? rowTotals(row) : null;
  if (row.sources === undefined || row.sources === null) return rowTotals(row);
  if (!Array.isArray(row.sources)) {
    const sources = sourceMap(row.sources, filter);
    return sources.length > 0 ? sumTotals(sources) : null;
  }
  return row.sources.length > 0 && row.sources.every(source => filter.direct(source) !== null) ? rowTotals(row) : null;
}

function readNodes(nodes: Row[], filter: SourceFilter): ExternalDirectNode[] {
  const kept: ExternalDirectNode[] = [];
  for (const row of nodes) {
    const node = name(row.node, "node");
    const totals = nodeTotals(row, filter);
    if (totals) kept.push({ node, status: optionalText(row.status), lastSeenAt: instant(row.last_seen_at), ...totals });
  }
  return kept.sort((a, b) => b.totalTokens - a.totalTokens);
}

function reportedWindow(meta: Row, requested: ExternalDirectWindow): ExternalDirectWindow {
  const since = meta.since ?? requested.since;
  const until = meta.until ?? requested.until;
  if (!isCivilDate(since) || !isCivilDate(until) || since > until
    || since < requested.since || until > requested.until) invalid("window");
  return { since, until };
}

/**
 * Rebuild direct usage from an aggregator summary. The aggregator's own `totals` include OCX
 * traffic, so they are never read: every number comes from a row attributed to a direct source.
 */
export function normalizeExternalDirectUsage(payload: unknown, requested: ExternalDirectWindow): ExternalDirectReport {
  const body = record(payload, "payload");
  const meta = record(body.meta ?? {}, "meta");
  if (meta.granularity !== undefined && meta.granularity !== "day") invalid("granularity");
  const window = reportedWindow(meta, requested);
  const filter = new SourceFilter();

  const bySource = rows(body.by_source, "by_source");
  const series = rows(body.series, "series");
  const byModel = rows(body.by_model, "by_model");
  if (!bySource && !byModel && !series) invalid("payload: no per-source rows");

  const days = readDays(series ?? [], window, filter);
  const models = readModels(byModel ?? [], filter);
  const nodes = readNodes(rows(body.by_node, "by_node") ?? [], filter);
  const sourceRows = bySource?.flatMap(row => {
    const source = filter.directRow(row);
    return source ? [{ source, ...rowTotals(row) }] : [];
  });
  const sources = mergeBySource(sourceRows ?? (byModel ? models : days.flatMap(day => day.sources)));
  const totals = sumTotals(sources);
  const addsUp = (items: readonly ExternalDirectTotals[]) => {
    const sum = sumTotals(items);
    return sum.totalTokens === totals.totalTokens && sum.requests === totals.requests;
  };

  const dedup = record(meta.dedup_summary ?? {}, "dedup_summary");
  return {
    status: "ok",
    window,
    lastSyncedAt: nodes.map(node => node.lastSeenAt).filter(at => at !== null).sort().at(-1) ?? instant(meta.generated_at),
    totals,
    days,
    sources,
    nodes,
    models,
    reconciled: { days: addsUp(days), nodes: addsUp(nodes), models: addsUp(models) },
    ignoredSources: [...filter.ignored].sort(),
    dedupSummary: {
      skippedOcxOmpRecords: count(dedup, "total_skipped_ocx_omp_records"),
      skippedOcxCodexFiles: count(dedup, "total_skipped_ocx_codex_files"),
      doubleCountGuard: optionalText(dedup.double_count_guard),
    },
  };
}
