import { useMemo } from "react";
import type { ExternalDirectReport, ExternalDirectTotals } from "../../../../src/usage/external-direct";
import type { Locale, TFn } from "../../i18n/shared";
import { formatTokens } from "../../format-tokens";
import { formatEstimatedUsdValue, formatMediumDateTime } from "../../intl-formatters";
import { formatProviderDisplayName } from "../../provider-icons";
import { modelLabel } from "../../model-display";
import { sectionAnchorId } from "../../section-anchors";
import { DataSurfaceSkeleton } from "../data-surface";
import { Notice } from "../../ui";
import { Button } from "@/components/ui-v2/button";
import { SegmentedControl } from "@/components/ui-v2/segmented-control";
import { UsageHeatmapPanel } from "./usage-activity";
import { ShareBar, UsageWorkspaceSection } from "./usage-breakdown";
import {
  formatExactCount, OCX_SOURCE, usageOriginReport,
  type UsageOrigin, type UsageOriginModel, type UsageOriginReport, type UsageSourceRow,
} from "./usage-direct";
import { Stat } from "./usage-metrics";
import type { DirectUsageState } from "./use-direct-usage";
import { buildHeatmap, formatCalendarDate, reportBars, type Range, type UsageResponse } from "./usage-model";

const MAX_MODEL_ROWS = 100;

const SOURCE_NAMES: Record<string, string> = {
  [OCX_SOURCE]: "OCX",
  "agy-direct": "AGY",
  "codex-direct": "Codex",
  "omp-direct": "OMP",
  "omp-google-direct": "OMP · Google",
  "gemini-cli-direct": "Gemini CLI",
  "claude-direct": "Claude",
};

export function UsageOriginControl({ origin, onOrigin, t }: { origin: UsageOrigin; onOrigin: (origin: UsageOrigin) => void; t: TFn }) {
  return (
    <SegmentedControl
      aria-label={t("usageDirect.scopeLabel")}
      value={origin}
      onChange={onOrigin}
      items={[
        { value: "all", label: t("usageDirect.all") },
        { value: "ocx", label: SOURCE_NAMES[OCX_SOURCE] },
        { value: "direct", label: t("usageDirect.direct") },
      ]}
    />
  );
}

/** Abbreviated for scanning, exact on hover. */
function Tokens({ value, locale }: { value: number | string; locale: Locale }) {
  const exact = formatExactCount(value, locale);
  return <span className="usage-cell-main mono" title={exact}>{typeof value === "number" ? formatTokens(value, locale) : exact}</span>;
}

function SourceName({ source }: { source: string }) {
  return (
    <div className="flex flex-col">
      <span className="font-medium text-fg">{SOURCE_NAMES[source] ?? source}</span>
      <span className="font-mono text-xs text-fg-subtle">{source}</span>
    </div>
  );
}

function Cost({ row, costBasis, locale, t }: { row: UsageSourceRow; costBasis: string | null; locale: Locale; t: TFn }) {
  const basis = row.source === OCX_SOURCE ? t("usage.col.apiListPrice")
    : costBasis === null || costBasis === "reference" ? t("usageDirect.basisReference")
    : costBasis === "subscription-included" ? t("usageDirect.basisSubscription") : costBasis;
  return (
    <>
      <span className="usage-cell-main mono">{row.costUsd === null ? t("usage.unavailable") : formatEstimatedUsdValue(row.costUsd, locale)}</span>
      <span className="badge badge-muted">{basis}</span>
    </>
  );
}

function OriginCards({ report, direct, ocx, activeDays, locale, t }: {
  report: UsageOriginReport; direct: ExternalDirectReport; ocx: UsageResponse | null; activeDays: number; locale: Locale; t: TFn;
}) {
  const number = new Intl.NumberFormat(locale);
  const totals = direct.totals;
  const cost = (value: number | null | undefined) => value === null || value === undefined ? t("usage.unavailable") : formatEstimatedUsdValue(value, locale);
  const facts: [string, string][] = [
    [t("usage.col.inputTokens"), number.format(totals.inputTokens)],
    [t("usage.card.cachedTokens"), number.format(totals.cacheReadTokens)],
    [t("usage.card.cacheWriteTokens"), number.format(totals.cacheWriteTokens)],
    [t("usage.col.outputTokens"), number.format(totals.outputTokens)],
  ];
  const requestSplit = (own: number, other: number) => t("usageDirect.split", {
    total: formatExactCount(report.requests, locale),
    ocx: number.format(own),
    direct: number.format(other),
  });
  const tokenSplit = (own: number, other: number) => t("usageDirect.split", {
    total: formatExactCount(report.totalTokens, locale),
    ocx: number.format(own),
    direct: number.format(other),
  });
  return (
    <div className="flex flex-col gap-2.5">
      <div className="@container overflow-hidden rounded-[12px] bg-surface ring-1 ring-line" role="group" aria-label={t("usage.section.overview")}>
        <div className="grid grid-cols-1 *:-mt-px *:-ml-px *:border-t *:border-l *:border-line @md:grid-cols-2 @3xl:grid-cols-4">
          <Stat label={t("usage.card.requests")} value={formatExactCount(report.requests, locale)}
            foot={ocx ? requestSplit(ocx.summary.requests, totals.requests) : t("usageV2.activeDaysFoot", { days: number.format(activeDays) })} />
          <Stat label={t("usage.card.totalTokens")} value={typeof report.totalTokens === "number" ? formatTokens(report.totalTokens, locale) : formatExactCount(report.totalTokens, locale)}
            foot={ocx ? tokenSplit(ocx.summary.totalTokens, totals.totalTokens) : t("usage.heatmap.tooltipTokens", { tokens: number.format(totals.totalTokens) })} />
          {ocx && <Stat label={t("usageDirect.ocxCost")} hint={`${t("usage.cost.total")}. ${t("usage.cost.disclaimer")}`}
            value={cost(ocx.summary.estimatedCostUsd)} foot={t("usage.col.apiListPrice")} />}
          <Stat label={t("usageDirect.refCost")} hint={t("usageDirect.refCostHint")} value={cost(totals.directRefCostUsd)} foot={t("usageDirect.refCostFoot")} />
          {!ocx && <Stat label={t("usageDirect.thinking")} value={number.format(totals.thinkingTokens)} foot={t("usageDirect.thinkingFoot")} />}
        </div>
      </div>
      {!ocx && (
        <dl className="m-0 flex flex-wrap items-baseline gap-x-5 gap-y-1 px-1 text-[13px]">
          {facts.map(([label, value]) => (
            <div key={label} className="usage-fact flex items-baseline gap-1.5">
              <dt className="text-fg-subtle">{label}</dt>
              <dd className="usage-fact-value m-0 font-medium text-fg-muted tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function SourcesTable({ report, locale, t }: { report: UsageOriginReport; locale: Locale; t: TFn }) {
  return (
    <UsageWorkspaceSection title={t("usageDirect.sources")} titleId="usage-sources-title" meta={String(report.sources.length)}>
      <div className="tbl-wrap usage-v2-tbl">
        <table className="tbl">
          <thead><tr>
            <th>{t("usageDirect.source")}</th><th>{t("usage.col.share")}</th><th className="num">{t("usage.col.tokens")}</th>
            <th className="num">{t("usageDirect.cost")}</th><th className="num">{t("usage.col.requests")}</th>
          </tr></thead>
          <tbody>{report.sources.map(row => (
            <tr key={row.source} data-source={row.source}>
              <td><SourceName source={row.source} /></td>
              <td><ShareBar ratio={Number(report.totalTokens) > 0 ? Number(row.totalTokens) / Number(report.totalTokens) : 0} /></td>
              <td className="num"><Tokens value={row.totalTokens} locale={locale} /></td>
              <td className="num"><Cost row={row} costBasis={null} locale={locale} t={t} /></td>
              <td className="num">{formatExactCount(row.requests, locale)}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </UsageWorkspaceSection>
  );
}

function DirectTokenCells({ totals, locale }: { totals: ExternalDirectTotals; locale: Locale }) {
  return (
    <>
      <td className="num mono">{formatTokens(totals.inputTokens, locale)} / {formatTokens(totals.outputTokens, locale)}</td>
      <td className="num mono">{formatTokens(totals.cacheReadTokens, locale)} / {formatTokens(totals.cacheWriteTokens, locale)}</td>
      <td className="num mono">{formatTokens(totals.thinkingTokens, locale)}</td>
    </>
  );
}

function OriginModelRow({ row, total, detailed, locale, t }: { row: UsageOriginModel; total: number | string; detailed: boolean; locale: Locale; t: TFn }) {
  const provider = formatProviderDisplayName(row.provider, t);
  return (
    <tr>
      <td title={`${row.model} · ${provider}`}>
        <span className="usage-cell-main mono font-medium text-fg">{modelLabel(row.model)}</span>
        <span className="usage-cell-sub">{SOURCE_NAMES[row.source] ?? row.source} · {provider}</span>
      </td>
      <td className="num"><Tokens value={Number(row.totalTokens)} locale={locale} /><ShareBar ratio={Number(total) > 0 ? Number(row.totalTokens) / Number(total) : 0} /></td>
      <td className="num"><Cost row={row} costBasis={row.costBasis} locale={locale} t={t} /></td>
      <td className="num">{row.requests}</td>
      {detailed && row.direct && <DirectTokenCells totals={row.direct} locale={locale} />}
    </tr>
  );
}

function OriginModelsTable({ report, detailed, locale, t }: { report: UsageOriginReport; detailed: boolean; locale: Locale; t: TFn }) {
  return (
    <UsageWorkspaceSection title={t("usage.section.models")} titleId="usage-models-title" meta={String(report.models.length)}>
      <div className="tbl-wrap usage-v2-tbl">
        <table className="tbl usage-models-tbl">
          <thead><tr>
            <th>{t("logs.col.model")}</th><th className="num">{t("usage.col.tokens")}</th>
            <th className="num">{t("usageDirect.cost")}</th><th className="num">{t("usage.col.requests")}</th>
            {detailed && <>
              <th className="num">{t("usageV2.colInputOutput")}</th>
              <th className="num">{t("usageDirect.cacheReadWrite")}</th>
              <th className="num" title={t("usageDirect.thinkingFoot")}>{t("usageDirect.thinking")}</th>
            </>}
          </tr></thead>
          <tbody>{report.models.slice(0, MAX_MODEL_ROWS).map(row => (
            <OriginModelRow key={JSON.stringify([row.source, row.provider, row.model, row.costBasis])}
              row={row} total={report.totalTokens} detailed={detailed} locale={locale} t={t} />
          ))}</tbody>
        </table>
      </div>
    </UsageWorkspaceSection>
  );
}

function NodesTable({ direct, locale, t }: { direct: ExternalDirectReport; locale: Locale; t: TFn }) {
  return (
    <UsageWorkspaceSection title={t("usageDirect.nodes")} titleId="usage-nodes-title" meta={String(direct.nodes.length)}>
      <div className="tbl-wrap usage-v2-tbl">
        <table className="tbl">
          <thead><tr>
            <th>{t("usageDirect.node")}</th><th>{t("usage.col.share")}</th><th className="num">{t("usage.col.tokens")}</th>
            <th className="num">{t("usage.col.requests")}</th><th className="num">{t("usageDirect.lastSeen")}</th>
          </tr></thead>
          <tbody>{direct.nodes.map(row => (
            <tr key={row.node} data-node={row.node}>
              <td>
                <div className="flex flex-col">
                  <span className="mono font-medium text-fg">{row.node}</span>
                  {row.status && <span className="text-xs text-fg-subtle">{row.status}</span>}
                </div>
              </td>
              <td><ShareBar ratio={direct.totals.totalTokens > 0 ? row.totalTokens / direct.totals.totalTokens : 0} /></td>
              <td className="num"><Tokens value={row.totalTokens} locale={locale} /></td>
              <td className="num">{row.requests}</td>
              <td className="num">{formatMediumDateTime(row.lastSeenAt ?? undefined, locale) ?? t("usage.unavailable")}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </UsageWorkspaceSection>
  );
}

function GuardPanel({ direct, locale, t }: { direct: ExternalDirectReport; locale: Locale; t: TFn }) {
  const number = new Intl.NumberFormat(locale);
  const { skippedOcxOmpRecords, skippedOcxCodexFiles, doubleCountGuard } = direct.dedupSummary;
  const counted = (value: number | null) => value === null ? t("usage.unavailable") : number.format(value);
  const facts: [string, string][] = [
    [t("usageDirect.guardState"), doubleCountGuard ?? t("usage.unavailable")],
    [t("usageDirect.skippedOmp"), counted(skippedOcxOmpRecords)],
    [t("usageDirect.skippedCodex"), counted(skippedOcxCodexFiles)],
    [t("usageDirect.lastSynced"), formatMediumDateTime(direct.lastSyncedAt ?? undefined, locale) ?? t("usage.unavailable")],
    ...(direct.ignoredSources.length > 0 ? [[t("usageDirect.ignored"), direct.ignoredSources.join(", ")] as [string, string]] : []),
  ];
  return (
    <UsageWorkspaceSection title={t("usageDirect.guard")} titleId="usage-guard-title">
      <dl className="m-0 grid grid-cols-2 gap-x-6 gap-y-3 lg:grid-cols-4">
        {facts.map(([label, value]) => (
          <div key={label} className="flex min-w-0 flex-col gap-0.5">
            <dt className="text-xs text-fg-subtle">{label}</dt>
            <dd className="m-0 text-[15px] font-semibold break-words text-fg tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="m-0 text-xs leading-5 text-fg-subtle">{t("usageDirect.guardHelp")}</p>
    </UsageWorkspaceSection>
  );
}

interface OriginViewProps { ocx: UsageResponse | null; range: Range; customWindow: boolean; locale: Locale; t: TFn }

function UsageOriginView({ direct, ocx, range, customWindow, locale, t }: OriginViewProps & { direct: ExternalDirectReport }) {
  const report = useMemo(() => usageOriginReport(direct, ocx), [direct, ocx]);
  const bars = useMemo(() => reportBars(report.days, range, customWindow), [report.days, range, customWindow]);
  const heatmap = useMemo(() => buildHeatmap(report.days, customWindow), [report.days, customWindow]);
  const activeDays = report.days.filter(day => day.requests > 0).length;
  const chartSummary = {
    requests: typeof report.requests === "number" ? report.requests : Number(report.requests),
    totalTokens: typeof report.totalTokens === "number" ? report.totalTokens : Number(report.totalTokens),
  };
  const { days, nodes, models } = direct.reconciled;
  const nodesOmitted = !ocx && !nodes && direct.nodes.length === 0;
  const sections = [
    { id: "overview", body: <>
      <OriginCards report={report} direct={direct} ocx={ocx} activeDays={activeDays} locale={locale} t={t} />
      <UsageHeatmapPanel key={`${range}:${customWindow}`} defaultView={customWindow || range === "all" ? "calendar" : "bars"}
        heatmap={heatmap} bars={bars} summary={chartSummary} locale={locale} t={t} />
    </> },
    { id: "sources", body: <SourcesTable report={report} locale={locale} t={t} /> },
    { id: "models", body: <OriginModelsTable report={report} detailed={!ocx} locale={locale} t={t} /> },
    ...(ocx || nodesOmitted ? [] : [{ id: "nodes", body: <NodesTable direct={direct} locale={locale} t={t} /> }]),
    { id: "guard", body: <GuardPanel direct={direct} locale={locale} t={t} /> },
  ];
  return (
    <div className="usage-workspace-root">
      <section className="usage-workspace-main flex flex-col gap-4" aria-label={t("usage.workspace.report")}>
        <p className="m-0 text-[13px] text-fg-muted">
          {t("usageDirect.utcNote", { since: formatCalendarDate(direct.window.since, locale), until: formatCalendarDate(direct.window.until, locale) })}
        </p>
        {!(days && nodes && models) && <Notice tone="warn">{t("usageDirect.mismatch")}</Notice>}
        {nodesOmitted && <div data-direct-nodes="omitted"><Notice tone="warn">{t("usageDirect.nodesUnverified")}</Notice></div>}
        {sections.map(section => (
          <div key={section.id} id={sectionAnchorId("usage", section.id)} className="usw-body usw-section-block flex flex-col gap-4">
            {section.body}
          </div>
        ))}
      </section>
    </div>
  );
}

/** `native` says the proxy's own report is still on screen below this line. */
export function DirectUsageUnavailable({ direct, native = false, t }: { direct: DirectUsageState; native?: boolean; t: TFn }) {
  return (
    <p className="m-0 flex flex-wrap items-center gap-2 text-[13px] text-fg-muted" role="status" data-direct-usage="unavailable">
      {t(native ? "usageDirect.unavailableNative" : "usageDirect.unavailable")}
      <Button variant="outline" size="sm" disabled={direct.refreshing} onClick={() => direct.refresh()}>{t("common.retry")}</Button>
    </p>
  );
}

/** Direct usage alone, or combined with the proxy's own report when `ocx` is given. */
export function DirectUsageBody({ direct, ...view }: OriginViewProps & { direct: DirectUsageState }) {
  if (!direct.usage) return <DataSurfaceSkeleton label={view.t("usage.loading")} rows={6} className="usage-v2-skeleton" />;
  if (direct.usage.status === "unavailable") return <DirectUsageUnavailable direct={direct} t={view.t} />;
  return <UsageOriginView direct={direct.usage} {...view} />;
}
