import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import type { Root } from "react-dom/client";
import { normalizeExternalDirectUsage } from "../../src/usage/external-direct";
import type { UsageResponse } from "../src/components/v2-usage/usage-model";
import { expectedDirect, externalUsageSummary } from "../../tests/helpers/external-usage-fixture";
import { resetApiAuthFetchForTests } from "../src/api";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { dayDetail, dayPlotTokens } from "../src/components/v2-usage/usage-model";
import { addExact } from "../src/components/v2-usage/exact-count";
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
  expect(report.requests).toBe(String(15 + direct.totals.requests));

  expect(formatExactCount(addExact(huge, 1.5), "en")).toBe("9,007,199,254,740,991.5");
  expect(addExact(huge, 0.25)).toBe("9007199254740990.25");
  expect(addExact(huge, 1e-7)).toBe("9007199254740990.0000001");
  expect(addExact(huge, 15)).toBe("9007199254741005");
  expect(addExact(1.5, 15)).toBe("16.5");
  expect(addExact(1.5, 1.5)).toBe("3");
  expect(addExact(-0, 0)).toBe("0");

  const fractional = usageOriginReport(direct, {
    ...ocx,
    summary: { ...ocx.summary, totalTokens: 1.5, requests: 1 },
    days: [{ date: "2026-12-30", requests: 1, totalTokens: 1.5, models: [] }],
  } as UsageResponse);
  expect(fractional.totalTokens).toBe(addExact(1.5, direct.totals.totalTokens));
  expect(formatExactCount(fractional.totalTokens, "en")).toBe(formatExactCount(addExact(1.5, direct.totals.totalTokens), "en"));
});

test("All day charts keep the combined exact total on overflow instead of dropping a ledger", () => {
  const window = { since: "2026-12-29", until: "2026-12-31" };
  const directHuge = {
    ...normalizeExternalDirectUsage(externalUsageSummary(["2026-12-30"], window), window),
    totals: {
      requests: 2, inputTokens: 9_007_199_254_740_990, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 0, thinkingTokens: 0, totalTokens: 9_007_199_254_740_990, directRefCostUsd: null,
    },
    days: [{
      date: "2026-12-30",
      requests: 2, inputTokens: 9_007_199_254_740_990, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 0, thinkingTokens: 0, totalTokens: 9_007_199_254_740_990, directRefCostUsd: null,
      sources: [{
        source: "agy-direct",
        requests: 2, inputTokens: 9_007_199_254_740_990, cacheReadTokens: 0, cacheWriteTokens: 0,
        outputTokens: 0, thinkingTokens: 0, totalTokens: 9_007_199_254_740_990, directRefCostUsd: null,
      }],
    }],
  };
  const ocxSmall = {
    summary: {
      requests: 2, totalTokens: 15, estimatedCostUsd: 0,
      inputTokens: 15, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0,
    },
    days: [
      { date: "2026-12-29", requests: 1, totalTokens: 100, models: [] },
      { date: "2026-12-30", requests: 2, totalTokens: 15, models: [] },
    ],
    models: [],
  } as UsageResponse;
  const combined = usageOriginReport(directHuge, ocxSmall);
  const expected = (BigInt(9_007_199_254_740_990) + 15n).toString();
  expect(combined.totalTokens).toBe(expected);
  expect(formatExactCount(combined.totalTokens, "en")).toBe(BigInt(expected).toLocaleString("en"));
  const overflowDay = combined.days.find(day => day.date === "2026-12-30")!;
  const smallDay = combined.days.find(day => day.date === "2026-12-29")!;
  expect(overflowDay.exactTotalTokens).toBe(expected);
  expect(formatExactCount(overflowDay.exactTotalTokens!, "en")).toBe("9,007,199,254,741,005");
  expect(formatExactCount(overflowDay.exactTotalTokens!, "en")).not.toBe("15");
  expect(dayPlotTokens(overflowDay)).toBeGreaterThan(dayPlotTokens(smallDay));
  const detail = dayDetail(overflowDay, "en", ((key, vars) => {
    if (key === "usage.chart.dayDetail") return `${vars!.date}: ${vars!.requests} requests, ${vars!.tokens} tokens`;
    if (key === "usageV2.dayModelUnavailable") return "unavailable";
    return key;
  }) as never);
  expect(detail).toContain("9,007,199,254,741,005 tokens");
  expect(detail).not.toContain("15 tokens");

  const fractionalDirect = {
    ...normalizeExternalDirectUsage(externalUsageSummary(["2026-12-30"], window), window),
    totals: {
      requests: 1, inputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 0, thinkingTokens: 0, totalTokens: 15, directRefCostUsd: null,
    },
    days: [{
      date: "2026-12-30",
      requests: 1, inputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 0, thinkingTokens: 0, totalTokens: 15, directRefCostUsd: null,
      sources: [{
        source: "agy-direct",
        requests: 1, inputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0,
        outputTokens: 0, thinkingTokens: 0, totalTokens: 15, directRefCostUsd: null,
      }],
    }],
  };
  const fractionalOcx = {
    summary: {
      requests: 1, totalTokens: 1.5, estimatedCostUsd: 0,
      inputTokens: 1.5, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0,
    },
    days: [{ date: "2026-12-30", requests: 1, totalTokens: 1.5, models: [] }],
    models: [],
  } as UsageResponse;
  const fractional = usageOriginReport(fractionalDirect, fractionalOcx);
  expect(fractional.totalTokens).toBe("16.5");
  expect(fractional.days[0]!.exactTotalTokens).toBe("16.5");
  expect(formatExactCount(fractional.days[0]!.exactTotalTokens!, "en")).toBe("16.5");
  expect(dayPlotTokens(fractional.days[0]!)).toBe(16.5);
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

async function applyPre2020Window() {
  const win = dom.window;
  await act(async () => {
    host.querySelector<HTMLButtonElement>(".usage-range-toggle")!.click();
  });
  const inputs = [...host.querySelectorAll<HTMLInputElement>("input[type='datetime-local']")];
  expect(inputs).toHaveLength(2);
  await act(async () => {
    for (const [input, value] of [[inputs[0]!, "2019-12-29T00:00"], [inputs[1]!, "2019-12-30T00:00"]] as const) {
      input.value = value;
      input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      input.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
    }
    host.querySelector<HTMLFormElement>("#usage-range-panel")!
      .dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
  });
}

test("disabled capability stays disabled across a pre-2020 window", async () => {
  let directCalls = 0;
  direct = () => {
    directCalls += 1;
    return Response.json({ status: "disabled" });
  };
  await mount();
  expect(originControl()).toBeNull();
  const before = directCalls;
  await applyPre2020Window();
  expect(directCalls).toBe(before);
  expect(originControl()).toBeNull();
});

test("enabled capability keeps scope controls on a synthetic empty pre-2020 window", async () => {
  let directCalls = 0;
  direct = window => {
    directCalls += 1;
    return available(window);
  };
  await mount();
  expect(originControl()).not.toBeNull();
  const before = directCalls;
  await applyPre2020Window();
  expect(directCalls).toBe(before);
  expect(originControl()).not.toBeNull();
});

test("unknown capability does not offer scopes from a synthetic empty pre-2020 report", async () => {
  let directCalls = 0;
  direct = () => {
    directCalls += 1;
    return new Promise(() => {}) as unknown as Response;
  };
  await mount();
  expect(originControl()).toBeNull();
  const before = directCalls;
  await applyPre2020Window();
  expect(directCalls).toBe(before);
  expect(originControl()).toBeNull();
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

test("All overflow day keeps combined exact total in the summary and day chart label", async () => {
  const huge = 9_007_199_254_740_990;
  const expected = (BigInt(huge) + 15n).toLocaleString("en");
  direct = window => Response.json({
    ...normalizeExternalDirectUsage(externalUsageSummary([day(0)], window), window),
    totals: {
      requests: 2, inputTokens: huge, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 0, thinkingTokens: 0, totalTokens: huge, directRefCostUsd: null,
    },
    days: [{
      date: day(0),
      requests: 2, inputTokens: huge, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 0, thinkingTokens: 0, totalTokens: huge, directRefCostUsd: null,
      sources: [{
        source: "agy-direct",
        requests: 2, inputTokens: huge, cacheReadTokens: 0, cacheWriteTokens: 0,
        outputTokens: 0, thinkingTokens: 0, totalTokens: huge, directRefCostUsd: null,
      }],
    }],
    sources: [{
      source: "agy-direct",
      requests: 2, inputTokens: huge, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 0, thinkingTokens: 0, totalTokens: huge, directRefCostUsd: null,
    }],
    models: [{
      source: "agy-direct", provider: "google-antigravity", model: "gemini-3-pro", costBasis: "subscription-included",
      requests: 2, inputTokens: huge, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 0, thinkingTokens: 0, totalTokens: huge, directRefCostUsd: null,
    }],
    nodes: [],
    reconciled: { days: true, nodes: true, models: true },
  });
  dom.setFetch((async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/usage/external-direct") {
      return direct({ since: url.searchParams.get("since")!, until: url.searchParams.get("until")! });
    }
    if (url.pathname !== "/api/usage") return new Response(null, { status: 503 });
    usageCalls.push(url);
    return Response.json({
      ...nativeReport(url),
      summary: {
        requests: 2, measuredRequests: 2, reportedRequests: 2, unreportedRequests: 0, unsupportedRequests: 0,
        estimatedRequests: 0, inputTokens: 15, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0,
        totalTokens: 15, coverageRatio: 1, estimatedCostUsd: 0,
      },
      days: [
        { date: day(1), requests: 1, measuredRequests: 1, totalTokens: 100, models: [] },
        { date: day(0), requests: 2, measuredRequests: 2, totalTokens: 15, models: [] },
      ],
      models: [{ provider: "openai", model: "ocx-only-model", requests: 2, totalTokens: 15, inputTokens: 15, outputTokens: 0, shareRatio: 1 }],
    });
  }) as typeof fetch);
  await mount();
  await choose("All");
  expect(report()).toContain(expected);
  expect(report()).not.toMatch(/\b15 tokens\b/);
  const barsToggle = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    .find(button => button.textContent === "Bars");
  expect(barsToggle).toBeTruthy();
  await act(async () => { barsToggle!.click(); });
  const daybars = [...host.querySelectorAll<HTMLButtonElement>("button.daybar")];
  expect(daybars.length).toBeGreaterThan(0);
  const labels = daybars.map(button => button.getAttribute("aria-label") ?? "");
  expect(labels.join("\n")).toContain(expected);
  expect(labels.join("\n")).not.toMatch(/\b15 tokens\b/);
  const heightOf = (button: HTMLButtonElement | undefined) => Number.parseFloat(
    button?.querySelector<HTMLElement>(":scope > span[aria-hidden='true']:last-of-type")?.style.height || "0",
  );
  const overflowBar = daybars.find(button => (button.getAttribute("aria-label") ?? "").includes(expected));
  const smallerBar = daybars.find(button => /\b100 tokens\b/.test(button.getAttribute("aria-label") ?? ""));
  expect(overflowBar).toBeTruthy();
  expect(smallerBar).toBeTruthy();
  expect(heightOf(overflowBar)).toBeGreaterThan(heightOf(smallerBar));
});

test("All mixed large Direct + fractional OCX keeps exact decimal on every surface", async () => {
  const huge = 9_007_199_254_740_990;
  const exact = "9,007,199,254,740,991.5";
  const rounded = "9,007,199,254,740,992";
  direct = window => Response.json({
    ...normalizeExternalDirectUsage(externalUsageSummary([day(0)], window), window),
    totals: {
      requests: 2, inputTokens: huge, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 0, thinkingTokens: 0, totalTokens: huge, directRefCostUsd: null,
    },
    days: [{
      date: day(0),
      requests: 2, inputTokens: huge, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 0, thinkingTokens: 0, totalTokens: huge, directRefCostUsd: null,
      sources: [{
        source: "agy-direct",
        requests: 2, inputTokens: huge, cacheReadTokens: 0, cacheWriteTokens: 0,
        outputTokens: 0, thinkingTokens: 0, totalTokens: huge, directRefCostUsd: null,
      }],
    }],
    sources: [{
      source: "agy-direct",
      requests: 2, inputTokens: huge, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 0, thinkingTokens: 0, totalTokens: huge, directRefCostUsd: null,
    }],
    models: [{
      source: "agy-direct", provider: "google-antigravity", model: "gemini-3-pro", costBasis: "subscription-included",
      requests: 2, inputTokens: huge, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: 0, thinkingTokens: 0, totalTokens: huge, directRefCostUsd: null,
    }],
    nodes: [],
    reconciled: { days: true, nodes: true, models: true },
  });
  dom.setFetch((async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/usage/external-direct") {
      return direct({ since: url.searchParams.get("since")!, until: url.searchParams.get("until")! });
    }
    if (url.pathname !== "/api/usage") return new Response(null, { status: 503 });
    usageCalls.push(url);
    return Response.json({
      ...nativeReport(url),
      summary: {
        requests: 1, measuredRequests: 1, reportedRequests: 1, unreportedRequests: 0, unsupportedRequests: 0,
        estimatedRequests: 0, inputTokens: 1.5, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0,
        totalTokens: 1.5, coverageRatio: 1, estimatedCostUsd: 0,
      },
      days: [
        { date: day(1), requests: 1, measuredRequests: 1, totalTokens: 100, models: [] },
        { date: day(0), requests: 1, measuredRequests: 1, totalTokens: 1.5, models: [] },
      ],
      models: [{ provider: "openai", model: "ocx-only-model", requests: 1, totalTokens: 1.5, inputTokens: 1.5, outputTokens: 0, shareRatio: 1 }],
    });
  }) as typeof fetch);
  await mount();
  await choose("All");
  expect(report()).toContain(exact);
  expect(report()).not.toContain(rounded);

  const barsToggle = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    .find(button => button.textContent === "Bars");
  expect(barsToggle).toBeTruthy();
  await act(async () => { barsToggle!.click(); });
  const daybars = [...host.querySelectorAll<HTMLButtonElement>("button.daybar")];
  const barLabels = daybars.map(button => button.getAttribute("aria-label") ?? "").join("\n");
  expect(barLabels).toContain(exact);
  expect(barLabels).not.toContain(rounded);
  const overflowBar = daybars.find(button => (button.getAttribute("aria-label") ?? "").includes(exact));
  expect(overflowBar).toBeTruthy();
  await act(async () => { overflowBar!.focus(); });
  const dayTip = document.querySelector(".daybar-tip")?.textContent ?? "";
  expect(dayTip).toContain(exact);
  expect(dayTip).not.toContain(rounded);

  const heatToggle = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    .find(button => button.textContent === "Calendar");
  expect(heatToggle).toBeTruthy();
  await act(async () => { heatToggle!.click(); });
  const heatCells = [...host.querySelectorAll<HTMLButtonElement>("button.heatmap-cell")];
  const heatLabels = heatCells.map(button => button.getAttribute("aria-label") ?? "").join("\n");
  expect(heatLabels).toContain(exact);
  expect(heatLabels).not.toContain(rounded);
  const overflowCell = heatCells.find(button => (button.getAttribute("aria-label") ?? "").includes(exact));
  expect(overflowCell).toBeTruthy();
  await act(async () => { overflowCell!.focus(); });
  const heatTip = document.querySelector(".heatmap-tip")?.textContent ?? "";
  expect(heatTip).toContain(exact);
  expect(heatTip).not.toContain(rounded);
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
