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
const COUNT_FIELDS = [
  "requests", "inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "thinkingTokens", "totalTokens",
] as const;
const MONEY_EPS = 1e-6;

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
  if (!Number.isSafeInteger(totalTokens) || totalTokens < 0) invalid("total_tokens");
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
  for (const field of COUNT_FIELDS) {
    into[field] += from[field];
    if (!Number.isSafeInteger(into[field]) || into[field] < 0) invalid(field);
  }
  if (from.directRefCostUsd === null) return;
  const next = (into.directRefCostUsd ?? 0) + from.directRefCostUsd;
  if (!Number.isFinite(next) || next < 0) invalid("direct_ref_cost_usd");
  into.directRefCostUsd = next;
}

function sumTotals(items: Iterable<ExternalDirectTotals>): ExternalDirectTotals {
  const total = emptyTotals();
  for (const item of items) addTotals(total, item);
  return total;
}

function moneyEqual(a: number | null, b: number | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return Math.abs(a - b) <= MONEY_EPS * Math.max(1, Math.abs(a), Math.abs(b));
}

function totalsEqual(left: ExternalDirectTotals, right: ExternalDirectTotals): boolean {
  return COUNT_FIELDS.every(field => left[field] === right[field])
    && moneyEqual(left.directRefCostUsd, right.directRefCostUsd);
}

function isOcxNode(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === OCX_NODE;
}

/** Admits direct sources and remembers the ones it could not classify. */
class SourceFilter {
  readonly ignored = new Set<string>();
  /** True when any OCX or unrecognized/non-`*-direct` source row was seen. */
  sawNonDirect = false;

  direct(value: unknown): string | null {
    const source = name(value, "source").toLowerCase();
    if (OCX_SOURCE_RE.test(source)) {
      this.sawNonDirect = true;
      return null;
    }
    if (DIRECT_SOURCE_RE.test(source)) return source;
    this.ignored.add(source);
    this.sawNonDirect = true;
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

function attributedNodeTotals(row: Row, filter: SourceFilter): ExternalDirectTotals | null {
  if (isOcxNode(row.node)) return null;
  if (row.source !== undefined && row.source !== null) return filter.direct(row.source) ? rowTotals(row) : null;
  if (!Array.isArray(row.sources)) {
    const sources = sourceMap(row.sources, filter);
    return sources.length > 0 ? sumTotals(sources) : null;
  }
  return row.sources.length > 0 && row.sources.every(source => filter.direct(source) !== null) ? rowTotals(row) : null;
}

const MAX_NESTED_DEPTH = 4;

function isPlainObject(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasPositiveOcxCost(row: Row): boolean {
  if (!Object.hasOwn(row, "ocx_cost_usd")) return false;
  const value = row.ocx_cost_usd;
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isDangerousKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

/** Recognized `*-direct` source with no `ocx` segment. */
function isDirectSource(value: unknown): boolean {
  if (typeof value !== "string" || value.trim() === "") return false;
  const source = value.trim().toLowerCase();
  return DIRECT_SOURCE_RE.test(source) && !OCX_SOURCE_RE.test(source);
}

/** Unknown non-OCX source names are listed; OCX names only mark non-direct. */
function rememberIgnoredSource(value: unknown, ignoredSources: Set<string>): void {
  if (typeof value !== "string" || value.trim() === "") return;
  const source = value.trim().toLowerCase();
  if (OCX_SOURCE_RE.test(source) || DIRECT_SOURCE_RE.test(source)) return;
  ignoredSources.add(source);
}

/** Cost-only walk under non-`sources`/`providers` keys (negative attribution). */
function nestedPositiveOcxCost(value: unknown, remaining: number): boolean {
  if (remaining < 0 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    for (const entry of value) if (nestedPositiveOcxCost(entry, remaining - 1)) return true;
    return false;
  }
  const row = value as Row;
  if (hasPositiveOcxCost(row)) return true;
  for (const [key, entry] of Object.entries(row)) {
    if (isDangerousKey(key)) continue;
    if (nestedPositiveOcxCost(entry, remaining - 1)) return true;
  }
  return false;
}

function markNonDirectSourceName(value: unknown, ignoredSources: Set<string>): boolean {
  if (isDirectSource(value)) return false;
  rememberIgnoredSource(value, ignoredSources);
  return true;
}

function rowSurfaceNonDirect(row: Row, ignoredSources: Set<string>): boolean {
  let found = hasPositiveOcxCost(row);
  if (typeof row.source === "string" && markNonDirectSourceName(row.source, ignoredSources)) found = true;
  return found;
}

/**
 * Row-level non-direct evidence: positive `ocx_cost_usd`, explicit non-direct `source`,
 * then nested `sources` / `providers` (depth-capped). Cost under other keys uses a separate walk.
 */
function inspectNestedRow(row: Row, ignoredSources: Set<string>, depth: number): boolean {
  let found = rowSurfaceNonDirect(row, ignoredSources);
  const next = Math.min(depth + 1, MAX_NESTED_DEPTH);
  if (row.sources !== undefined && inspectSourceCollection(row.sources, ignoredSources, next)) found = true;
  if (row.providers !== undefined && inspectProviderCollection(row.providers, ignoredSources, next)) found = true;
  if (nestedPositiveOcxCost(row, MAX_NESTED_DEPTH)) found = true;
  return found;
}

/** `sources` keys and string items are source names. */
function inspectSourceCollection(value: unknown, ignoredSources: Set<string>, depth: number): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return markNonDirectSourceName(value, ignoredSources);
  const atCap = depth >= MAX_NESTED_DEPTH;
  if (Array.isArray(value)) {
    let found = false;
    for (const entry of value) {
      if (typeof entry === "string") {
        if (markNonDirectSourceName(entry, ignoredSources)) found = true;
      } else if (isPlainObject(entry)) {
        if (atCap) {
          if (rowSurfaceNonDirect(entry, ignoredSources)) found = true;
        } else if (inspectNestedRow(entry, ignoredSources, depth + 1)) {
          found = true;
        }
      } else if (entry !== undefined && entry !== null) {
        found = true;
      }
    }
    return found;
  }
  if (isPlainObject(value)) {
    let found = false;
    for (const [key, entry] of Object.entries(value)) {
      if (isDangerousKey(key)) continue;
      if (markNonDirectSourceName(key, ignoredSources)) found = true;
      if (!isPlainObject(entry)) continue;
      if (atCap) {
        if (rowSurfaceNonDirect(entry, ignoredSources)) found = true;
      } else if (inspectNestedRow(entry, ignoredSources, depth + 1)) {
        found = true;
      }
    }
    return found;
  }
  return true;
}

/** `providers` keys are provider names — never source names. */
function inspectProviderCollection(value: unknown, ignoredSources: Set<string>, depth: number): boolean {
  if (value === undefined || value === null) return false;
  const atCap = depth >= MAX_NESTED_DEPTH;
  if (Array.isArray(value)) {
    let found = false;
    for (const entry of value) {
      if (!isPlainObject(entry)) continue;
      if (atCap) {
        if (rowSurfaceNonDirect(entry, ignoredSources) || nestedPositiveOcxCost(entry, 0)) found = true;
      } else if (inspectNestedRow(entry, ignoredSources, depth + 1)) {
        found = true;
      }
    }
    return found;
  }
  if (isPlainObject(value)) {
    let found = false;
    for (const [key, entry] of Object.entries(value)) {
      if (isDangerousKey(key) || !isPlainObject(entry)) continue;
      if (atCap) {
        if (rowSurfaceNonDirect(entry, ignoredSources) || nestedPositiveOcxCost(entry, 0)) found = true;
      } else if (inspectNestedRow(entry, ignoredSources, depth + 1)) {
        found = true;
      }
    }
    return found;
  }
  return false;
}

function rowHasNonDirectEvidence(row: Row, filter: SourceFilter): boolean {
  if (isOcxNode(row.node) || inspectNestedRow(row, filter.ignored, 0)) {
    filter.sawNonDirect = true;
    return true;
  }
  return false;
}

/**
 * Payload-wide OCX / non-direct evidence that forbids admitting unattributed machines.
 * Nested `sources` classify source names; nested `providers` never do. Both still surface
 * positive `ocx_cost_usd` and explicit non-direct `source` (including zero-cost `source: "ocx"`).
 */
function payloadHasNonDirectEvidence(body: Row, nodes: Row[], filter: SourceFilter): boolean {
  if (isPlainObject(body.totals) && inspectNestedRow(body.totals, filter.ignored, 0)) {
    filter.sawNonDirect = true;
    return true;
  }
  for (const table of [
    rows(body.by_source, "by_source"),
    rows(body.by_provider, "by_provider"),
    rows(body.by_model, "by_model"),
    rows(body.series, "series"),
  ]) {
    if (!table) continue;
    for (const row of table) {
      if (rowHasNonDirectEvidence(row, filter)) return true;
    }
  }
  for (const row of nodes) {
    if (rowHasNonDirectEvidence(row, filter)) return true;
  }
  return filter.sawNonDirect;
}

/**
 * Keep attributed direct nodes; for unattributed `by_node` rows, only keep them when the payload
 * contains zero non-direct traffic and the machine totals reconcile to the verified source totals.
 */
function readNodes(
  nodes: Row[],
  filter: SourceFilter,
  totals: ExternalDirectTotals,
  allowUnattributed: boolean,
): { nodes: ExternalDirectNode[]; reconciled: boolean } {
  const kept: ExternalDirectNode[] = [];
  let sawUnattributed = false;
  for (const row of nodes) {
    const node = name(row.node, "node");
    if (isOcxNode(row.node)) continue;
    const attributed = row.source !== undefined && row.source !== null
      || (row.sources !== undefined && row.sources !== null);
    if (attributed) {
      const totalsForNode = attributedNodeTotals(row, filter);
      if (totalsForNode) kept.push({
        node, status: optionalText(row.status), lastSeenAt: instant(row.last_seen_at), ...totalsForNode,
      });
      continue;
    }
    sawUnattributed = true;
    if (!allowUnattributed || hasPositiveOcxCost(row)) {
      return { nodes: [], reconciled: false };
    }
    kept.push({ node, status: optionalText(row.status), lastSeenAt: instant(row.last_seen_at), ...rowTotals(row) });
  }
  const ordered = kept.sort((a, b) => b.totalTokens - a.totalTokens);
  if (sawUnattributed && !totalsEqual(sumTotals(ordered), totals)) return { nodes: [], reconciled: false };
  return { nodes: ordered, reconciled: totalsEqual(sumTotals(ordered), totals) };
}

function reportedWindow(meta: Row, requested: ExternalDirectWindow): ExternalDirectWindow {
  const since = meta.since ?? requested.since;
  const until = meta.until ?? requested.until;
  if (!isCivilDate(since) || !isCivilDate(until) || since > until
    || since < requested.since || until > requested.until) invalid("window");
  return { since, until };
}

/**
 * Rebuild direct usage from an aggregator summary. Aggregator `totals` are never used to compute
 * Direct totals (`totals.ocx_cost_usd` is negative attribution evidence only); every Direct number
 * comes from a row attributed to a direct source.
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

  const nodeRows = rows(body.by_node, "by_node") ?? [];
  // Scan payload-wide non-direct evidence before reading attributed tables so ignored /
  // OCX-only rows (including dropped oracle-ocx machines) still forbid unattributed nodes.
  const hasNonDirectEvidence = payloadHasNonDirectEvidence(body, nodeRows, filter);
  const days = readDays(series ?? [], window, filter);
  const models = readModels(byModel ?? [], filter);
  const sourceRows = bySource?.flatMap(row => {
    const source = filter.directRow(row);
    return source ? [{ source, ...rowTotals(row) }] : [];
  });
  const sources = mergeBySource(sourceRows ?? (byModel ? models : days.flatMap(day => day.sources)));
  const totals = sumTotals(sources);
  const allowUnattributed = !hasNonDirectEvidence && !filter.sawNonDirect;
  const { nodes, reconciled: nodesReconciled } = readNodes(
    nodeRows,
    filter,
    totals,
    allowUnattributed,
  );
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
    reconciled: {
      days: totalsEqual(sumTotals(days), totals),
      nodes: nodesReconciled,
      models: totalsEqual(sumTotals(models), totals),
    },
    ignoredSources: [...filter.ignored].sort(),
    dedupSummary: {
      skippedOcxOmpRecords: count(dedup, "total_skipped_ocx_omp_records"),
      skippedOcxCodexFiles: count(dedup, "total_skipped_ocx_codex_files"),
      doubleCountGuard: optionalText(dedup.double_count_guard),
    },
  };
}
