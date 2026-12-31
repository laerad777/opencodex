import { useCallback, useState } from "react";
import type { ExternalDirectReport, ExternalDirectUsage, ExternalDirectWindow } from "../../../../src/usage/external-direct";
import { useDataSurface } from "../../data-surface";
import type { ClassifierStageFilter } from "../../pages/logs-filter";
import { isEmptyDirectWindow, isExternalDirectUsage, type EmptyDirectWindow, type UsageOrigin } from "./usage-direct";
import type { SourceFilter } from "./usage-source";

type OfferedUsage = ExternalDirectReport | { status: "unavailable" };
const EMPTY_DIRECT_REPORT = (window: EmptyDirectWindow): ExternalDirectReport => ({
  status: "ok",
  window: { since: window.since, until: window.until },
  lastSyncedAt: null,
  totals: {
    requests: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
    thinkingTokens: 0, totalTokens: 0, directRefCostUsd: null,
  },
  days: [], sources: [], nodes: [], models: [],
  reconciled: { days: true, nodes: true, models: true },
  ignoredSources: [],
  dedupSummary: { skippedOcxOmpRecords: null, skippedOcxCodexFiles: null, doubleCountGuard: null },
});

export interface DirectUsageState {
  /** This server has an aggregator configured, so the page may offer the wider scopes. */
  offered: boolean;
  /** Null while the first read of a window is in flight. */
  usage: OfferedUsage | null;
  unavailable: boolean;
  refreshing: boolean;
  refresh: () => void;
}

/**
 * Usage recorded outside the proxy. `offered` stays false until this server reports a configured
 * aggregator, so a stock install, an older proxy and a failed first read all show no extra control.
 */
function useDirectUsage(
  apiBase: string,
  window: ExternalDirectWindow | EmptyDirectWindow,
  session: { generation: number; blocked: boolean },
  enabled: boolean,
): DirectUsageState {
  const { since, until } = window;
  const empty = isEmptyDirectWindow(window);
  const key = `ocx.usage.direct:${JSON.stringify([apiBase, since, until, empty, session.generation])}`;
  const load = useCallback(async (signal: AbortSignal): Promise<ExternalDirectUsage> => {
    if (empty) return EMPTY_DIRECT_REPORT(window);
    const query = new URLSearchParams({ since, until, granularity: "day" });
    const response = await fetch(`${apiBase}/api/usage/external-direct?${query}`, { signal, cache: "no-store" });
    const next: unknown = response.ok ? await response.json() : null;
    if (!isExternalDirectUsage(next)) throw new Error("direct usage unavailable");
    return next;
  }, [apiBase, since, until, empty, window]);
  const active = enabled && !session.blocked;
  const resource = useDataSurface<ExternalDirectUsage>(key, [key], load, { isEmpty: () => false, enabled: active });

  const [offeredBy, setOfferedBy] = useState<string | null>(null);
  const status = active ? resource.data?.status : undefined;
  if (status === "disabled" && offeredBy === apiBase) setOfferedBy(null);
  if (status !== undefined && status !== "disabled" && offeredBy !== apiBase) setOfferedBy(apiBase);
  const offered = active && status !== "disabled" && (status !== undefined || offeredBy === apiBase);

  let usage: OfferedUsage | null = null;
  if (offered && resource.data && resource.data.status !== "disabled") usage = resource.data;
  else if (offered && resource.state.showError) usage = { status: "unavailable" };
  return { offered, usage, unavailable: usage?.status === "unavailable", refreshing: resource.state.refreshing, refresh: resource.refresh };
}

const EVERY_SOURCE: SourceFilter = { client: "all", device: { kind: "all" } };

interface UsageSelection { filter: SourceFilter | null; classifierStage: ClassifierStageFilter | undefined }

/**
 * Direct usage records no app, device or classifier, so any origin beyond the proxy's own drops
 * those filters. The page keeps the selection and gets it back with the OCX origin.
 */
export function useUsageOrigin(
  apiBase: string,
  window: ExternalDirectWindow | EmptyDirectWindow,
  session: { generation: number; blocked: boolean },
  enabled: boolean,
  selection: UsageSelection,
) {
  const [selected, setOrigin] = useState<UsageOrigin>("ocx");
  const direct = useDirectUsage(apiBase, window, session, enabled);
  const origin = direct.offered ? selected : "ocx";
  const effective: UsageSelection = origin === "ocx" ? selection : { filter: EVERY_SOURCE, classifierStage: undefined };
  return { origin, setOrigin, direct, ...effective };
}
