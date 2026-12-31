import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CACHE_WRITE_1H_OVER_5M,
  calculateCost,
  estimateAttemptCost,
  estimateComboCost,
  estimateRequestCost,
  normalizeCostTokens,
  tokensPerSecond,
} from "../../src/usage/cost";
import type { ExpectedPriceOverlay } from "../../src/usage/expected-prices";
import {
  readRecentUsageEntries,
  readUsageSnapshotForManagement,
  resetUsageReadCacheForTests,
  usageLogPath,
  usageReadCacheStatsForTests,
  type PersistedUsageEntry,
} from "../../src/usage/log";
import {
  createUsageSummaryAccumulator,
  projectUsageSummary,
  restoreUsageSummaryAccumulator,
  summarizeUsage,
} from "../../src/usage/summary";
import { isValidTotalOnlyTokens, usageDisplayTotalTokens } from "../../src/usage/totals";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const OVERLAYS: ExpectedPriceOverlay[] = [
  {
    provider: "test-vendor",
    model: "test-model",
    cost4: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    source: "unit-test",
    verifiedAt: "2026-01-01",
    status: "verified",
  },
];

describe("usage totals clamping and total-only validation", () => {
  test("isValidTotalOnlyTokens accepts non-negative safe integers and rejects invalid numbers", () => {
    expect(isValidTotalOnlyTokens(0)).toBe(true);
    expect(isValidTotalOnlyTokens(42)).toBe(true);
    expect(isValidTotalOnlyTokens(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(isValidTotalOnlyTokens(-1)).toBe(false);
    expect(isValidTotalOnlyTokens(1.5)).toBe(false);
    expect(isValidTotalOnlyTokens(Number.NaN)).toBe(false);
    expect(isValidTotalOnlyTokens(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isValidTotalOnlyTokens(Number.NEGATIVE_INFINITY)).toBe(false);
    expect(isValidTotalOnlyTokens(Number.MAX_SAFE_INTEGER + 1)).toBe(false);
    expect(isValidTotalOnlyTokens("10")).toBe(false);
    expect(isValidTotalOnlyTokens(undefined)).toBe(false);
  });

  test("usageDisplayTotalTokens clamps NaN, Infinity, and negative values without poisoning totals", () => {
    expect(usageDisplayTotalTokens(undefined, 120)).toBe(120);
    expect(usageDisplayTotalTokens(undefined, Number.NaN)).toBeUndefined();
    expect(usageDisplayTotalTokens(undefined, -5)).toBeUndefined();
    expect(usageDisplayTotalTokens(undefined, Number.POSITIVE_INFINITY)).toBeUndefined();

    expect(usageDisplayTotalTokens({ inputTokens: 100, outputTokens: 50 })).toBe(150);
    expect(usageDisplayTotalTokens({ inputTokens: 100, outputTokens: 50, totalTokens: 200 })).toBe(200);
    expect(usageDisplayTotalTokens({ inputTokens: 100, outputTokens: 50, totalTokens: 80 })).toBe(150);

    expect(usageDisplayTotalTokens({ inputTokens: 100, outputTokens: 50, totalTokens: Number.NaN })).toBe(150);
    expect(usageDisplayTotalTokens({ inputTokens: 100, outputTokens: 50, totalTokens: Number.NaN }, 220)).toBe(220);
    expect(usageDisplayTotalTokens({ inputTokens: 100, outputTokens: 50, totalTokens: Number.POSITIVE_INFINITY })).toBe(150);
    expect(usageDisplayTotalTokens({ inputTokens: 100, outputTokens: 50 }, Number.NaN)).toBe(150);
    expect(usageDisplayTotalTokens({ inputTokens: 100, outputTokens: 50 }, Number.POSITIVE_INFINITY)).toBe(150);
    expect(usageDisplayTotalTokens({ inputTokens: -25, outputTokens: 40 })).toBe(40);
    expect(usageDisplayTotalTokens({ inputTokens: Number.NaN, outputTokens: Number.NEGATIVE_INFINITY })).toBe(0);
    expect(usageDisplayTotalTokens({ inputTokens: Number.MAX_VALUE, outputTokens: Number.MAX_VALUE })).toBe(Number.MAX_VALUE);
  });
});

describe("cost normalization and pricing math edge cases", () => {
  test("normalizeCostTokens separates cached, 1h cache write, and reasoning tokens and fails closed on contradictions", () => {
    expect(normalizeCostTokens({
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadInputTokens: 600,
      cacheCreationInputTokens: 300,
      cacheCreation1hInputTokens: 100,
      reasoningOutputTokens: 120,
    })).toEqual({
      input: 100,
      output: 200,
      cacheRead: 600,
      cacheWrite: 300,
      cacheWrite1h: 100,
    });

    expect(normalizeCostTokens({
      inputTokens: 500,
      outputTokens: 50,
      cachedInputTokens: 500,
      cacheCreationInputTokens: 200,
    })).toEqual({
      input: 0,
      output: 50,
      cacheRead: 300,
      cacheWrite: 200,
    });

    expect(normalizeCostTokens({
      inputTokens: 500,
      outputTokens: 50,
      cacheCreationInputTokens: 0,
      cacheCreation1hInputTokens: 100,
    })).toEqual({
      input: 500,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
    });

    expect(normalizeCostTokens({
      inputTokens: 100,
      outputTokens: 10,
      cacheReadInputTokens: 80,
      cacheCreationInputTokens: 30,
    })).toBeNull();
    expect(normalizeCostTokens({ inputTokens: Number.NaN, outputTokens: 10 })).toBeNull();
    expect(normalizeCostTokens({ inputTokens: 100, outputTokens: -1 })).toBeNull();
    expect(normalizeCostTokens({ inputTokens: Number.POSITIVE_INFINITY, outputTokens: 10 })).toBeNull();
  });

  test("calculateCost prices 5m and 1h cache writes accurately and clamps non-finite or negative inputs", () => {
    const cost4 = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
    const breakdown = calculateCost(
      { input: 1_000_000, output: 500_000, cacheRead: 2_000_000, cacheWrite: 1_000_000, cacheWrite1h: 400_000 },
      cost4,
    );
    const expectedCacheWrite = 3.75 * 0.6 + 3.75 * CACHE_WRITE_1H_OVER_5M * 0.4;
    expect(breakdown.input).toBeCloseTo(3, 10);
    expect(breakdown.output).toBeCloseTo(7.5, 10);
    expect(breakdown.cacheRead).toBeCloseTo(0.6, 10);
    expect(breakdown.cacheWrite).toBeCloseTo(expectedCacheWrite, 10);
    expect(breakdown.total).toBeCloseTo(3 + 7.5 + 0.6 + expectedCacheWrite, 10);

    const badWrite1h = calculateCost(
      { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: -500_000 },
      cost4,
    );
    expect(badWrite1h.cacheWrite).toBe(0);
    expect(badWrite1h.total).toBeCloseTo(0.3, 10);

    const nanInputs = calculateCost(
      { input: Number.NaN, output: Number.POSITIVE_INFINITY, cacheRead: -10, cacheWrite: 100_000, cacheWrite1h: Number.NaN },
      { input: -5, output: Number.NaN, cacheRead: Number.POSITIVE_INFINITY, cacheWrite: 3.75 },
    );
    expect(nanInputs.input).toBe(0);
    expect(nanInputs.output).toBe(0);
    expect(nanInputs.cacheRead).toBe(0);
    expect(nanInputs.cacheWrite).toBeCloseTo(0.375, 10);
    expect(nanInputs.total).toBeCloseTo(0.375, 10);
  });

  test("tokensPerSecond rejects non-positive, non-finite, and overflow/underflow rates", () => {
    expect(tokensPerSecond(50, 2_000)).toBe(25);
    expect(tokensPerSecond(0, 1_000)).toBeNull();
    expect(tokensPerSecond(50, 0)).toBeNull();
    expect(tokensPerSecond(-10, 1_000)).toBeNull();
    expect(tokensPerSecond(10, -1)).toBeNull();
    expect(tokensPerSecond(Number.NaN, 1_000)).toBeNull();
    expect(tokensPerSecond(10, Number.POSITIVE_INFINITY)).toBeNull();
    expect(tokensPerSecond(10, Number.MIN_VALUE)).toBeNull();
    expect(tokensPerSecond(Number.MAX_VALUE, 1e-6)).toBeNull();
  });

  test("estimateRequestCost, estimateAttemptCost, and estimateComboCost fail closed on unmeasured, unpriced, or overflowing rows", () => {
    const priced = estimateRequestCost({
      provider: "test-vendor",
      model: "test-model",
      usageStatus: "reported",
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 200_000,
        cacheReadInputTokens: 500_000,
        cacheCreationInputTokens: 100_000,
        reasoningOutputTokens: 150_000,
      },
    }, OVERLAYS, [], new Map());
    expect(priced).not.toBeNull();
    expect(priced!.tokens).toEqual({ input: 400_000, output: 200_000, cacheRead: 500_000, cacheWrite: 100_000 });
    expect(priced!.cost.total).toBeCloseTo(0.4 * 3 + 0.2 * 15 + 0.5 * 0.3 + 0.1 * 3.75, 10);

    expect(estimateRequestCost({
      provider: "test-vendor",
      model: "test-model",
      usageStatus: "unreported",
      usage: { inputTokens: 100, outputTokens: 20 },
    }, OVERLAYS, [], new Map())).toBeNull();

    expect(estimateRequestCost({
      provider: "test-vendor",
      model: "test-model",
      usageStatus: "reported",
      usage: undefined,
    }, OVERLAYS, [], new Map())).toBeNull();

    expect(estimateRequestCost({
      provider: "test-vendor",
      model: "test-model",
      usageStatus: "reported",
      usage: { inputTokens: 100, outputTokens: 20, providerCredits: Number.NaN },
    }, OVERLAYS, [], new Map([["test-vendor", 0.05]]))).toBeNull();

    const overflowOverlays: ExpectedPriceOverlay[] = [{
      provider: "test-vendor",
      model: "overflow-model",
      cost4: { input: Number.MAX_VALUE, output: 0, cacheRead: 0, cacheWrite: 0 },
      source: "unit-test",
      verifiedAt: "2026-01-01",
      status: "verified",
    }];
    expect(estimateRequestCost({
      provider: "test-vendor",
      model: "overflow-model",
      usageStatus: "reported",
      usage: { inputTokens: 1_000_000_000, outputTokens: 0 },
    }, overflowOverlays, [], new Map())).toBeNull();

    expect(estimateAttemptCost({
      ordinal: 1,
      provider: "test-vendor",
      model: "test-model",
      usageStatus: "reported",
      usage: { inputTokens: 100, outputTokens: 20 },
      merged: { attempts: 2, durationMs: 50 },
    }, OVERLAYS, undefined, [], new Map())).toBeNull();

    expect(estimateComboCost([], OVERLAYS)).toBeNull();
    expect(estimateComboCost([
      { ordinal: 1, provider: "test-vendor", model: "test-model", usageStatus: "reported", usage: { inputTokens: 100, outputTokens: 50 } },
      { ordinal: 2, provider: "test-vendor", model: "test-model", usageStatus: "unreported" },
    ], OVERLAYS, undefined, [])).toBeNull();
  });
});

describe("usage log accounting and summary projection edge cases", () => {
  let home = "";
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-usage-audit-"));
    process.env.OPENCODEX_HOME = home;
    resetUsageReadCacheForTests();
  });

  afterEach(() => {
    resetUsageReadCacheForTests();
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(home);
  });

  test("unterminated final ledger line keeps exact byte accounting and fractional recent limits are floored", async () => {
    const makeRow = (id: string) => JSON.stringify({
      requestId: id,
      timestamp: 1_770_000_000_000,
      provider: "openai",
      model: "gpt-5.4",
      status: 200,
      durationMs: 120,
      usageStatus: "reported",
      usage: { inputTokens: 10, outputTokens: 5 },
    });

    writeFileSync(usageLogPath(), makeRow("r1"));
    const first = await readUsageSnapshotForManagement();
    expect(first.entries.map(e => e.requestId)).toEqual(["r1"]);
    expect(usageReadCacheStatsForTests().fullReads).toBe(1);

    const second = await readUsageSnapshotForManagement();
    expect(second.entries.map(e => e.requestId)).toEqual(["r1"]);
    expect(usageReadCacheStatsForTests().tailReads).toBe(1);

    appendFileSync(usageLogPath(), `\n${makeRow("r2")}\n${makeRow("r3")}\n`);
    expect(readRecentUsageEntries(0.5)).toEqual([]);
    expect(readRecentUsageEntries(0)).toEqual([]);
    expect(readRecentUsageEntries(-3)).toEqual([]);
    expect(readRecentUsageEntries(Number.NaN)).toEqual([]);
    expect(readRecentUsageEntries(2.9).map(e => e.requestId)).toEqual(["r2", "r3"]);
  });

  test("summarizeUsage and projectUsageSummary stay finite with partial, missing, and corrupt combo tokens", () => {
    const now = 1_770_000_000_000;
    const entries: PersistedUsageEntry[] = [
      {
        requestId: "req-combo",
        timestamp: now - 1_000,
        provider: "openai",
        model: "gpt-5.4",
        status: 200,
        durationMs: 500,
        usageStatus: "reported",
        attempts: [
          {
            ordinal: 1,
            provider: "openai",
            model: "gpt-5.4",
            adapter: "openai-responses",
            status: 200,
            durationMs: 300,
            sendCount: 1,
            recoveryKinds: [],
            usageStatus: "reported",
            usage: {
              inputTokens: 100,
              outputTokens: 40,
              cacheReadInputTokens: 20,
              reasoningOutputTokens: 15,
              totalTokens: Number.NaN,
            },
          },
          {
            ordinal: 2,
            provider: "anthropic",
            model: "claude-sonnet-4-6",
            adapter: "anthropic",
            status: 503,
            durationMs: 200,
            sendCount: 1,
            recoveryKinds: [],
            usageStatus: "unreported",
          },
        ],
      },
      {
        requestId: "req-total-only",
        timestamp: now - 500,
        provider: "openai",
        model: "gpt-5.4",
        status: 200,
        durationMs: 100,
        usageStatus: "reported",
        totalTokens: 75,
      },
    ];

    const full = summarizeUsage(entries, "7d", now);
    expect(full.summary.requests).toBe(2);
    expect(Number.isFinite(full.summary.totalTokens)).toBe(true);

    const projected = projectUsageSummary(full, { provider: "openai" }, entries);
    expect(projected.summary.requests).toBe(2);
    expect(projected.summary.inputTokens).toBe(100);
    expect(projected.summary.outputTokens).toBe(40);
    expect(projected.summary.cacheReadInputTokens).toBe(20);
    expect(projected.summary.reasoningOutputTokens).toBe(15);
    expect(projected.summary.totalTokens).toBe(215);

    const acc = createUsageSummaryAccumulator({ mode: "row-unique" });
    for (const entry of entries) acc.add(entry);
    const saved = [...acc.saveLines()];
    const restored = restoreUsageSummaryAccumulator(saved);
    expect(restored.summarize("7d", now).summary).toEqual(acc.summarize("7d", now).summary);
  });
});
