import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import type { Root } from "react-dom/client";
import { normalizeExternalDirectUsage } from "../../src/usage/external-direct";
import type { UsageResponse } from "../src/components/v2-usage/usage-model";
import { expectedDirect, externalUsageSummary } from "../../tests/helpers/external-usage-fixture";
import { resetApiAuthFetchForTests } from "../src/api";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { directUsageWindow, formatExactCount, usageOriginReport } from "../src/components/v2-usage/usage-direct";
import { LanguageProvider } from "../src/i18n/provider";
import Usage from "../src/pages/Usage";
import { installDom, type DomHarness } from "./helpers/dom-harness";

const OCX_REQUESTS = 40;
const OCX_TOKENS = 12_345_678;
const number = new Intl.NumberFormat("en");
let dom: DomHarness;
let root: Root;
let host: HTMLElement;
let direct: (window: { since: string; until: string }) => Response;
let usageCalls: URL[];
let serial = 0;

const day = (offset: number) => { const at = new Date(); at.setDate(at.getDate() - offset); return directUsageWindow("7d", null, at).until; };
const available = (window: { since: string; until: string }) =>
  Response.json(normalizeExternalDirectUsage(externalUsageSummary([day(1), day(0)], window), window));

function nativeReport(url: URL) {
  return {
    sourceFilter: { client: url.searchParams.get("client"), device: { kind: url.searchParams.get("device") } },
    legacyUnclassifiedRequests: 0, range: url.searchParams.get("range"), surface: "all", since: null, generatedAt: Date.now(),
    summary: { requests: OCX_REQUESTS, measuredRequests: OCX_REQUESTS, reportedRequests: OCX_REQUESTS, unreportedRequests: 0, unsupportedRequests: 0,
      estimatedRequests: 0, inputTokens: OCX_TOKENS, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: OCX_TOKENS, coverageRatio: 1, estimatedCostUsd: 9.5 },
    days: [{ date: day(0), requests: OCX_REQUESTS, measuredRequests: OCX_REQUESTS, totalTokens: OCX_TOKENS, models: [] }],
    models: [{ provider: "openai", model: "ocx-only-model", requests: OCX_REQUESTS, totalTokens: OCX_TOKENS, inputTokens: OCX_TOKENS, outputTokens: 0, shareRatio: 1 }],
    providers: [], historyTruncated: false, truncatedPrefixBytes: 0, entriesTruncated: false, entriesDropped: 0,
  };
}

beforeEach(() => {
  dom = installDom({ lang: "en", windowGlobals: ["sessionStorage", "ResizeObserver"], saveGlobals: ["fetch"] });
  resetApiAuthFetchForTests();
  clearClientResourceStoresForTests();
  usageCalls = [];
  direct = available;
  dom.setFetch((async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/usage/external-direct") {
      return direct({ since: url.searchParams.get("since")!, until: url.searchParams.get("until")! });
    }
    if (url.pathname !== "/api/usage") return new Response(null, { status: 503 });
    usageCalls.push(url);
    return Response.json(nativeReport(url));
  }) as typeof fetch);
});

afterEach(async () => {
  await dom.unmount(root);
  resetApiAuthFetchForTests();
  clearClientResourceStoresForTests();
  await dom.teardown();
});

async function mount() {
  host = document.createElement("div");
  document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(<LanguageProvider><Usage apiBase={`http://direct-${++serial}`} /></LanguageProvider>);
  });
}

const originControl = () => host.querySelector('[aria-label="Usage recorded by"]');
async function choose(label: string) {
  const button = [...originControl()!.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(item => item.textContent === label)!;
  await act(async () => button.click());
}
const report = () => host.querySelector(".usage-workspace-root")!.textContent!;

test("direct windows use the report's own day labels", () => {
  const now = new Date(2026, 2, 1, 0, 30);
  expect(directUsageWindow("7d", null, now)).toEqual({ since: "2026-02-23", until: "2026-03-01" });
  expect(directUsageWindow("30d", null, now)).toEqual({ since: "2026-01-31", until: "2026-03-01" });
  expect(directUsageWindow("all", null, now)).toEqual({ since: "2020-01-01", until: "2026-03-01" });
  const custom = (since: Date, until: Date) => directUsageWindow("30d", { since: since.getTime(), until: until.getTime() }, now);
  expect(custom(new Date(2026, 1, 3, 23, 59), new Date(2026, 1, 4, 0, 0, 59))).toEqual({ since: "2026-02-03", until: "2026-02-04" });
  expect(custom(new Date(2019, 11, 29), new Date(2019, 11, 30))).toEqual({ since: "2019-12-29", until: "2019-12-30", empty: true });
  expect(custom(new Date(2019, 11, 29), new Date(2020, 0, 3))).toEqual({ since: "2020-01-01", until: "2020-01-03" });
});

test("All combines OCX and Direct counters with exact BigInt arithmetic", () => {
  const window = { since: "2026-12-29", until: "2026-12-31" };
  const direct = normalizeExternalDirectUsage(externalUsageSummary(["2026-12-30"], window), window);
  const huge = 9_007_199_254_740_990;
  const ocx = {
    summary: {
      requests: 15, totalTokens: huge, estimatedCostUsd: 1,
      inputTokens: huge, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0,
    },
    days: [{ date: "2026-12-30", requests: 15, totalTokens: huge, models: [] }],
    models: [],
  } as UsageResponse;
  const report = usageOriginReport(direct, ocx);
  expect(report.totalTokens).toBe((BigInt(huge) + BigInt(direct.totals.totalTokens)).toString());
  expect(formatExactCount(report.totalTokens, "en")).toBe((BigInt(huge) + BigInt(direct.totals.totalTokens)).toLocaleString("en"));
  expect(report.requests).toBe(15 + direct.totals.requests);
});

test("a stock install shows the native report with no origin control", async () => {
  direct = () => Response.json({ status: "disabled" });
  await mount();
  expect(originControl()).toBeNull();
  const stock = report();
  await act(async () => root.unmount());
  host.remove();
  direct = available;
  await mount();
  expect(originControl()).not.toBeNull();
  expect(report()).toBe(stock);
});

test("each origin counts its own usage and All is exactly their sum", async () => {
  await mount();
  const expected = expectedDirect(2);
  await choose("Direct (non-OCX)");
  expect(report()).toContain(`${number.format(expected.totalTokens)} tokens`);
  expect(report()).toContain("Included in subscription");
  expect(report()).toContain("503,367");
  expect(report()).not.toContain("ocx-only-model");
  expect(host.querySelector('[data-node="oracle-ocx"]')).toBeNull();
  expect(host.querySelectorAll("[data-node]")).toHaveLength(4);

  await choose("All");
  expect(report()).toContain(`${number.format(OCX_TOKENS + expected.totalTokens)} = OCX ${number.format(OCX_TOKENS)} + direct ${number.format(expected.totalTokens)}`);
  expect(report()).toContain(`${number.format(OCX_REQUESTS + expected.requests)} = OCX ${number.format(OCX_REQUESTS)} + direct ${number.format(expected.requests)}`);
  expect(report()).toContain("$9.50");
  expect(host.querySelectorAll("[data-source]")).toHaveLength(4);
});

test("All drops app filters it cannot apply to direct usage and OCX restores them", async () => {
  await mount();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click());
  const codex = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(item => item.textContent?.startsWith("Codex"))!;
  await act(async () => codex.click());
  expect(usageCalls.at(-1)!.searchParams.get("client")).toBe("codex");
  await choose("All");
  expect(host.querySelector('[aria-haspopup="dialog"]')).toBeNull();
  expect(report()).toContain(`OCX ${number.format(OCX_TOKENS)} +`);
  await choose("OCX");
  expect(host.querySelector('[aria-haspopup="dialog"]')?.textContent).toContain("Codex");
});

test("an unreachable aggregator keeps the native report on screen and offers a retry", async () => {
  direct = () => Response.json({ status: "unavailable", reason: "unreachable" });
  await mount();
  expect(host.textContent).toContain("The figures below are OCX usage only.");
  expect(report()).toContain("ocx-only-model");
  await choose("All");
  expect(report()).toContain("ocx-only-model");
  await choose("Direct (non-OCX)");
  expect(host.querySelector(".usage-workspace-root")).toBeNull();
  expect(host.textContent).toContain("Direct usage is unavailable right now.");
  direct = available;
  const retry = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Retry")!;
  await act(async () => retry.click());
  expect(report()).toContain(`${number.format(expectedDirect(2).totalTokens)} tokens`);
});
