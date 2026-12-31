import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isRewrittenUpstreamError,
  normalizeUpstreamHttpErrorResponse,
  sanitizeUpstreamErrorText,
} from "../../src/adapters/upstream-http-error";
import {
  COMBO_REQUEST_RATE_COOLDOWN_MS,
  clearComboTargetCooldowns,
  comboFailureCooldownScope,
  comboFailureDecision,
  comboTargetCooldownExpiry,
  coolComboTarget,
  coolComboTargetForCommittedTerminal,
  isComboTargetInCooldown,
} from "../../src/combos/failover";
import {
  advanceComboAfterFailure,
  clearComboSelectionState,
  pickComboTarget,
  pickComboTargetWithWait,
  settleComboReprobeSuccess,
} from "../../src/combos/resolve";
import { saveConfig } from "../../src/config";
import { createTurnReplayState, runInTurnReplayScope, sealTurnReplay } from "../../src/lib/turn-replay-gate";
import {
  clearKeyCooldowns,
  getKeyCooldownUntil,
  parseQuotaResetAt,
  rateLimitRetryDelayMs,
  rateLimitRetryPolicyFor,
  rotateKeyOn429,
  rotateProviderTransportOn401,
  rotateProviderTransportOn429,
  rotateProviderTransportOnAnthropicBilling,
  rotateProviderTransportOnConcurrentLimit,
} from "../../src/providers/key-failover";
import {
  providerModelResponsesTerminalRepair,
  providerModelResponsesUpstreamStreaming,
  providerModelWireDefault,
} from "../../src/providers/registry";
import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_STALL_TIMEOUT_SEC,
  MIN_JSON_BODY_READ_MS,
  resolveConnectTimeoutMs,
  resolveJsonBodyReadTimeoutMs,
  resolveStallTimeoutSec,
} from "../../src/stall-timeout";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const NOW = Date.UTC(2026, 10, 15, 12, 0, 0);
const TEN_MINUTES_MS = 10 * 60_000;
const ONE_MINUTE_MS = 60_000;

function multiProviderComboConfig(extraCombo: Record<string, unknown> = {}): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "opengateway",
    providers: {
      opengateway: {
        adapter: "openai-chat",
        baseUrl: "https://apis.opengateway.ai/v1",
        apiKey: "og-key",
        models: ["eco-fast", "eco-pro"],
      },
      strata: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:8080/v1",
        apiKey: "strata-local",
        models: ["local-main", "local-backup"],
      },
      openrouter: {
        adapter: "openai-chat",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "or-key",
        models: ["deepseek/deepseek-chat"],
      },
    },
    combos: {
      edge: {
        strategy: "failover",
        targets: [
          { provider: "opengateway", model: "eco-fast" },
          { provider: "opengateway", model: "eco-pro" },
          { provider: "strata", model: "local-main" },
          { provider: "openrouter", model: "deepseek/deepseek-chat" },
        ],
        ...extraCombo,
      },
    },
  } as unknown as OcxConfig;
}

afterEach(() => {
  clearComboTargetCooldowns();
  clearComboSelectionState();
  clearKeyCooldowns();
});

describe("402 out-of-credit and OpenRouter budget failover", () => {
  test("OpenGateway 402 without a structured code hops and cools every target on that provider for 10 minutes", () => {
    const config = multiProviderComboConfig();
    const first = pickComboTarget(config, "edge", { now: NOW })!;
    expect(first.target).toMatchObject({ provider: "opengateway", model: "eco-fast" });

    const body = JSON.stringify({ error: { message: "Insufficient credits on OpenGateway eco tier" } });
    expect(comboFailureDecision(402, body)).toBe("hop");
    const scope = comboFailureCooldownScope(402, body);
    expect(scope).toBe("provider");

    const next = advanceComboAfterFailure(config, first, {
      now: NOW,
      status: 402,
      message: body,
      cooldownScope: scope,
    })!;
    expect(next.target).toMatchObject({ provider: "strata", model: "local-main" });

    for (const model of ["eco-fast", "eco-pro"]) {
      expect(comboTargetCooldownExpiry("edge", { provider: "opengateway", model }, NOW)).toBe(NOW + TEN_MINUTES_MS);
    }
    expect(isComboTargetInCooldown("edge", { provider: "strata", model: "local-main" }, NOW)).toBe(false);
  });

  test.each([
    "credit_balance_exhausted",
    "credit_balance_too_low",
    "billing_hard_limit_reached",
    "organization_spend_limit_exceeded",
  ])("structured billing exhaustion code %s cools for 10 minutes", code => {
    const target = { provider: "opengateway", model: "eco-fast" };
    coolComboTarget("edge", target, { now: NOW, status: 402, code, message: "billing limit" });
    expect(comboTargetCooldownExpiry("edge", target, NOW)).toBe(NOW + TEN_MINUTES_MS);
  });

  test("OpenRouter 402 weight_exceeds_budget hops with scope none and does not take a 10-minute credit hold", () => {
    const message = "This request's maximum cost exceeds your available credits.";
    expect(comboFailureDecision(402, message, { code: "weight_exceeds_budget" })).toBe("hop");
    expect(comboFailureCooldownScope(402, message, { code: "weight_exceeds_budget" })).toBe("none");

    const target = { provider: "openrouter", model: "deepseek/deepseek-chat" };
    coolComboTarget("edge", target, { now: NOW, status: 402, code: "weight_exceeds_budget", message });
    expect(comboTargetCooldownExpiry("edge", target, NOW)).toBe(NOW + ONE_MINUTE_MS);
  });

  test("explicit Retry-After on 402 still outranks the 10-minute default", () => {
    const target = { provider: "opengateway", model: "eco-fast" };
    coolComboTarget("edge", target, { now: NOW, status: 402, retryAfter: "45", message: "Out of credits" });
    expect(comboTargetCooldownExpiry("edge", target, NOW)).toBe(NOW + 45_000);
  });
});

describe("429 rate-limit and concurrency-limit failover", () => {
  test("429 concurrency_limit_exceeded and 403 concurrent caps use the 5-second short cooldown", () => {
    const targetA = { provider: "opengateway", model: "eco-fast" };
    const targetB = { provider: "opengateway", model: "eco-pro" };

    coolComboTarget("edge", targetA, {
      now: NOW,
      status: 429,
      code: "concurrency_limit_exceeded",
      message: "Too many concurrent requests in flight.",
    });
    expect(comboTargetCooldownExpiry("edge", targetA, NOW)).toBe(NOW + COMBO_REQUEST_RATE_COOLDOWN_MS);

    coolComboTarget("edge", targetB, {
      now: NOW,
      status: 403,
      code: "access_terminated_error",
      message: "You've reached your concurrent request limit. Please wait.",
    });
    expect(comboTargetCooldownExpiry("edge", targetB, NOW)).toBe(NOW + COMBO_REQUEST_RATE_COOLDOWN_MS);
  });

  test("concurrency prose paired with daily/quota exhaustion keeps the longer cooldown", () => {
    const target = { provider: "opengateway", model: "eco-fast" };
    coolComboTarget("edge", target, {
      now: NOW,
      status: 429,
      code: "concurrency_limit_exceeded",
      message: "Concurrent request limit reached; daily quota exceeded.",
    });
    expect(comboTargetCooldownExpiry("edge", target, NOW)).toBe(NOW + TEN_MINUTES_MS);
  });

  test("malformed Retry-After strings like -5 or garbage do not collapse key-failover waits to 1ms", () => {
    const policy = rateLimitRetryPolicyFor({ retryOn429: { intervalMs: 5_000, maxIntervalMs: 60_000 } } as OcxProviderConfig)!;
    for (const badHeader of ["-5", "-1.5", "foo 1", "not-a-date"]) {
      expect(rateLimitRetryDelayMs(policy, badHeader, NOW)).toBe(5_000);
    }
    const validHttpDate = new Date(NOW + 12_000).toUTCString();
    expect(rateLimitRetryDelayMs(policy, validHttpDate, NOW)).toBe(12_000);
    expect(rateLimitRetryDelayMs(policy, "0", NOW)).toBe(1);
  });

  test("parseQuotaResetAt pins timezone-less ISO timestamps and date-only strings to UTC", () => {
    const base = Date.UTC(2026, 8, 9, 0, 0, 0);
    const isoBody = JSON.stringify({
      error: { code: "rate_limit_error", message: "Weekly Limit Exhausted. Will reset at 2026-09-09T03:30:06" },
    });
    const spaceBody = JSON.stringify({
      error: { code: "rate_limit_error", message: "Weekly Limit Exhausted. Will reset at 2026-09-09 03:30:06" },
    });
    const dateOnlyBody = JSON.stringify({
      error: { code: 429, message: "Monthly Limit Exhausted. Resets at 2026-09-10" },
    });
    expect(parseQuotaResetAt(isoBody, base)).toBe(Date.UTC(2026, 8, 9, 3, 30, 6));
    expect(parseQuotaResetAt(spaceBody, base)).toBe(Date.UTC(2026, 8, 9, 3, 30, 6));
    expect(parseQuotaResetAt(dateOnlyBody, base)).toBe(Date.UTC(2026, 8, 10, 0, 0, 0));
  });
});

describe("502/503 Strata standby/offline and stall/timeout failover", () => {
  test("Strata 502/503 standby cools only the failed target for 60s and hops to the next target", () => {
    const config = multiProviderComboConfig({
      targets: [
        { provider: "strata", model: "local-main" },
        { provider: "strata", model: "local-backup" },
        { provider: "openrouter", model: "deepseek/deepseek-chat" },
      ],
    });
    const first = pickComboTarget(config, "edge", { now: NOW })!;
    expect(first.target).toMatchObject({ provider: "strata", model: "local-main" });

    for (const status of [502, 503] as const) {
      expect(comboFailureDecision(status, "Strata upstream standby")).toBe("hop");
      expect(comboFailureCooldownScope(status, "Strata upstream standby")).toBe("target");
    }

    const next = advanceComboAfterFailure(config, first, {
      now: NOW,
      status: 503,
      message: "Strata local model standby",
      cooldownScope: "target",
    })!;
    expect(next.target).toMatchObject({ provider: "strata", model: "local-backup" });
    expect(comboTargetCooldownExpiry("edge", first.target, NOW)).toBe(NOW + ONE_MINUTE_MS);
    expect(isComboTargetInCooldown("edge", next.target, NOW)).toBe(false);
  });

  test("post-send non-replayable 502 codes stop immediately without hopping", () => {
    expect(comboFailureDecision(502, "stream dropped", { code: "upstream_closed_before_response" })).toBe("stop");
    expect(comboFailureDecision(502, "no response", { code: "upstream_no_response" })).toBe("stop");
  });

  test("stall-timeout handles local Strata defaults and guards non-finite public connect budgets", () => {
    expect(resolveConnectTimeoutMs(undefined, { localUpstream: true })).toBe(0);
    expect(resolveStallTimeoutSec(undefined, { localUpstream: true })).toBe(0);
    expect(resolveJsonBodyReadTimeoutMs(undefined, { localUpstream: true })).toBe(0);
    expect(resolveJsonBodyReadTimeoutMs(15, { localUpstream: true })).toBe(15_000);

    expect(resolveConnectTimeoutMs(undefined, { localUpstream: false })).toBe(DEFAULT_CONNECT_TIMEOUT_MS);
    expect(resolveStallTimeoutSec(undefined, { localUpstream: false })).toBe(DEFAULT_STALL_TIMEOUT_SEC);
    expect(resolveJsonBodyReadTimeoutMs(undefined, { localUpstream: false }, Number.NaN)).toBe(DEFAULT_CONNECT_TIMEOUT_MS);
    expect(resolveJsonBodyReadTimeoutMs(undefined, { localUpstream: false }, Number.POSITIVE_INFINITY)).toBe(DEFAULT_CONNECT_TIMEOUT_MS);
    expect(resolveJsonBodyReadTimeoutMs(undefined, { localUpstream: false }, 1_000)).toBe(MIN_JSON_BODY_READ_MS);
  });

  test("committed-terminal stall cools briefly using deterministic now without shortening a longer live cooldown", () => {
    const target = { provider: "strata", model: "local-main" };
    coolComboTargetForCommittedTerminal({
      comboId: "edge",
      terminalStatus: "incomplete",
      terminalReason: "upstream_stall_timeout",
      servingAttempt: { provider: "strata", model: "local-main", status: 502 },
      httpStatus: 502,
      now: NOW,
    });
    expect(comboTargetCooldownExpiry("edge", target, NOW)).toBe(NOW + ONE_MINUTE_MS);

    coolComboTarget("edge", target, { now: NOW, status: 429, retryAfter: "600" });
    coolComboTargetForCommittedTerminal({
      comboId: "edge",
      terminalStatus: "incomplete",
      terminalReason: "upstream_stall_timeout",
      servingAttempt: { provider: "strata", model: "local-main", status: 502 },
      httpStatus: 502,
      now: NOW,
    });
    expect(comboTargetCooldownExpiry("edge", target, NOW)).toBe(NOW + TEN_MINUTES_MS);
  });
});

describe("cooldown calculation, reprobe, wait, and preview edge cases", () => {
  test("non-finite cooldownMs falls back cleanly instead of poisoning cooldownUntil with NaN", () => {
    const target = { provider: "strata", model: "local-main" };
    coolComboTarget("edge", target, { now: NOW, cooldownMs: Number.NaN });
    expect(comboTargetCooldownExpiry("edge", target, NOW)).toBe(NOW + ONE_MINUTE_MS);
    expect(isComboTargetInCooldown("edge", target, NOW + ONE_MINUTE_MS)).toBe(false);
  });

  test("pickComboTargetWithWait returns null immediately on a pre-aborted signal even when targets are healthy", async () => {
    const config = multiProviderComboConfig({ strategy: "round-robin" });
    const abort = new AbortController();
    abort.abort(new DOMException("cancelled", "AbortError"));

    const pick = await pickComboTargetWithWait(config, "edge", {
      now: NOW,
      waitForCooldownMs: 5_000,
      abortSignal: abort.signal,
    });
    expect(pick).toBeNull();
  });

  test("pickComboTargetWithWait skips a target whose eligible predicate throws during wait scanning", async () => {
    const config = multiProviderComboConfig({
      targets: [
        { provider: "strata", model: "local-main" },
        { provider: "openrouter", model: "deepseek/deepseek-chat" },
      ],
    });
    coolComboTarget("edge", { provider: "strata", model: "local-main" }, { now: NOW, cooldownMs: 1_000 });
    coolComboTarget("edge", { provider: "openrouter", model: "deepseek/deepseek-chat" }, { now: NOW, cooldownMs: 2_000 });

    const sleeps: number[] = [];
    const pick = await pickComboTargetWithWait(config, "edge", {
      now: NOW,
      waitForCooldownMs: 5_000,
      allowCooldownReprobe: false,
      eligible: target => {
        if (target.provider === "strata") throw new Error("metadata unavailable");
        return true;
      },
      sleep: async ms => { sleeps.push(ms); },
    });
    expect(sleeps).toEqual([2_000]);
    expect(pick?.target).toMatchObject({ provider: "openrouter", model: "deepseek/deepseek-chat" });
  });

  test("least-used preview does not create persistent selection state or mutate counts", () => {
    const config = multiProviderComboConfig({ strategy: "least-used" });
    const previewA = pickComboTarget(config, "edge", { now: NOW, preview: true });
    const previewB = pickComboTarget(config, "edge", { now: NOW, preview: true });
    expect(previewA?.target.model).toBe("eco-fast");
    expect(previewB?.target.model).toBe("eco-fast");
  });

  test("reprobe settlement clears only the proved target and leaves unprobed siblings cooled", () => {
    const config = multiProviderComboConfig({
      targets: [
        { provider: "strata", model: "local-main" },
        { provider: "openrouter", model: "deepseek/deepseek-chat" },
      ],
      cooldownReprobe: { enabled: true, intervalMs: 60_000 },
    });
    coolComboTarget("edge", { provider: "strata", model: "local-main" }, { now: NOW, status: 503, retryAfter: "300" });
    coolComboTarget("edge", { provider: "openrouter", model: "deepseek/deepseek-chat" }, { now: NOW, status: 429, retryAfter: "300" });

    const probePick = pickComboTarget(config, "edge", { now: NOW })!;
    expect(probePick.target).toMatchObject({ provider: "strata", model: "local-main" });
    expect(pickComboTarget(config, "edge", { now: NOW })).toBeNull();

    settleComboReprobeSuccess(probePick);
    expect(isComboTargetInCooldown("edge", { provider: "strata", model: "local-main" }, NOW)).toBe(false);
    expect(isComboTargetInCooldown("edge", { provider: "openrouter", model: "deepseek/deepseek-chat" }, NOW)).toBe(true);
  });
});

describe("mid-stream sealed-turn replay safety, registry prototype safety, and error sanitization", () => {
  let home = "";
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-edge-audit-"));
    process.env.OPENCODEX_HOME = home;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(home);
  });

  test("sealed mid-stream turn refuses every key-failover rotation including Anthropic billing", () => {
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "anthropic",
      providers: {
        anthropic: {
          adapter: "anthropic",
          authMode: "key",
          baseUrl: "https://api.anthropic.com",
          apiKey: "key-one",
          apiKeyPool: [
            { id: "k1", key: "key-one" },
            { id: "k2", key: "key-two" },
          ],
        },
      },
    };
    saveConfig(config);
    const routed = config.providers.anthropic!;
    const turn = createTurnReplayState();
    sealTurnReplay("non-replayable", turn);

    runInTurnReplayScope(turn, () => {
      expect(rotateProviderTransportOnAnthropicBilling(config, "anthropic", routed, { now: NOW, attemptedKey: "key-one" })).toBeNull();
      expect(rotateProviderTransportOn429(config, "anthropic", routed, { now: NOW, attemptedKey: "key-one" })).toBeNull();
      expect(rotateProviderTransportOn401(config, "anthropic", routed, { now: NOW, attemptedKey: "key-one" })).toBeNull();
      expect(rotateProviderTransportOnConcurrentLimit(config, "anthropic", routed, 429, "Too many concurrent requests", { now: NOW, attemptedKey: "key-one" })).toBeNull();
    });
    expect(getKeyCooldownUntil("anthropic", "k1", NOW)).toBeNull();
    expect(config.providers.anthropic?.apiKey).toBe("key-one");
  });

  test("malformed Retry-After on rotateKeyOn429 uses the 60s default cooldown instead of 1ms", () => {
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "og",
      providers: {
        og: {
          adapter: "openai-chat",
          authMode: "key",
          baseUrl: "https://apis.opengateway.ai/v1",
          apiKey: "key-one",
          apiKeyPool: [
            { id: "k1", key: "key-one" },
            { id: "k2", key: "key-two" },
          ],
        },
      },
    };
    saveConfig(config);
    const rotated = rotateKeyOn429(config, "og", "-5", NOW, "key-one");
    expect(rotated?.apiKey).toBe("key-two");
    expect(getKeyCooldownUntil("og", "k1", NOW)).toBe(NOW + ONE_MINUTE_MS);
  });

  test("registry per-model lookups ignore inherited Object.prototype keys without throwing", () => {
    const openGateway = { adapter: "openai-chat", baseUrl: "https://apis.opengateway.ai/v1", authMode: "key" as const };
    const allowedWires = new Set(["openai-chat", "openai-responses"]);
    for (const protoKey of ["constructor", "toString", "__proto__", "valueOf"]) {
      expect(providerModelWireDefault("opengateway", openGateway, protoKey, allowedWires, "responses")).toBeUndefined();
      expect(providerModelResponsesUpstreamStreaming("opengateway", openGateway, protoKey)).toBeUndefined();
      expect(providerModelResponsesTerminalRepair("opengateway", openGateway, protoKey)).toBeUndefined();
    }
  });

  test("upstream error normalization redacts Windows forward-slash paths and preserves retry headers", async () => {
    const sanitized = sanitizeUpstreamErrorText(
      "token sk-test-secret leaked at C:/Users/Operator/config.json and C:\\Users\\Operator\\key.txt",
    );
    expect(sanitized).not.toContain("C:/Users/Operator/config.json");
    expect(sanitized).not.toContain("C:\\Users\\Operator\\key.txt");
    expect(sanitized).toContain("[REDACTED_PATH]");

    const raw = new Response(JSON.stringify({ error: { type: "rate_limit_error", message: "limit hit" } }), {
      status: 429,
      statusText: "Too Many Requests",
      headers: { "content-encoding": "gzip", "content-length": "999", "retry-after": "30" },
    });
    const normalized = await normalizeUpstreamHttpErrorResponse(raw, {
      formatMessage: payload => `rewritten:${payload}`,
    });
    expect(isRewrittenUpstreamError(normalized)).toBe(true);
    expect(normalized.status).toBe(429);
    expect(normalized.headers.get("retry-after")).toBe("30");
    expect(normalized.headers.get("content-encoding")).toBeNull();
    expect(normalized.headers.get("content-length")).toBeNull();
    expect(await normalized.text()).toContain("rewritten:");
  });
});
