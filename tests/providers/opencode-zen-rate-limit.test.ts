import { describe, expect, test } from "bun:test";
import { resolveClientRetryAfter } from "../../src/lib/retry-after";
import {
  enrichOpenCodeZenRateLimitMessage,
  enrichOpenCodeZenUpstreamMessage,
  isOpenCodeZenRateLimitProvider,
  isTransientConsoleGoUploadRejection,
  OPENCODE_ZEN_OBSERVED_RPM_HINT,
  OPENCODE_ZEN_SYNTHETIC_RETRY_AFTER_SEC,
} from "../../src/providers/opencode-zen-rate-limit";

describe("isOpenCodeZenRateLimitProvider", () => {
  test("matches by providerName or canonical destination URL and rejects unrelated providers", () => {
    expect(isOpenCodeZenRateLimitProvider({ providerName: "opencode-zen" })).toBe(true);
    expect(isOpenCodeZenRateLimitProvider({ providerName: "  opencode-zen  " })).toBe(true);
    expect(isOpenCodeZenRateLimitProvider({
      providerName: "custom-alias",
      baseUrl: "https://opencode.ai/zen/v1",
      adapter: "openai-chat",
    })).toBe(true);
    expect(isOpenCodeZenRateLimitProvider({ providerName: "openai", baseUrl: "https://api.openai.com/v1" })).toBe(false);
    expect(isOpenCodeZenRateLimitProvider({ providerName: "custom-alias", baseUrl: "   " })).toBe(false);
    expect(isOpenCodeZenRateLimitProvider({})).toBe(false);
  });
});

describe("enrichOpenCodeZenRateLimitMessage", () => {
  const baseOpts = {
    status: 429,
    providerName: "opencode-zen",
    authMode: "key",
    hasApiKey: true,
    supportsHttpSameKeyRetry: true,
    now: 1_700_000_000_000,
  };

  test("enriches OpenAI-shaped rate_limit_exceeded code even when message lacks 'rate limit'", () => {
    const out = enrichOpenCodeZenUpstreamMessage("Too Many Requests", {
      ...baseOpts,
      upstreamErrorType: "requests",
      upstreamErrorCode: "rate_limit_exceeded",
    });
    expect(out).toContain(OPENCODE_ZEN_OBSERVED_RPM_HINT);
    expect(out).toContain(`Try again in ${OPENCODE_ZEN_SYNTHETIC_RETRY_AFTER_SEC}s.`);
    expect(out).toContain("providers.opencode-zen.retryOn429");
    expect(resolveClientRetryAfter({ status: 429, message: out, now: baseOpts.now })).toBe("15");
  });

  test("enriches Anthropic-shaped rate_limit_error and omits retryOn429 hint when unsupported", () => {
    const keyless = enrichOpenCodeZenRateLimitMessage("Too Many Requests", {
      ...baseOpts,
      upstreamErrorType: "rate_limit_error",
      hasApiKey: false,
    });
    expect(keyless).toContain(OPENCODE_ZEN_OBSERVED_RPM_HINT);
    expect(keyless).not.toContain("providers.opencode-zen.retryOn429");

    const oauth = enrichOpenCodeZenRateLimitMessage("Rate limit hit", {
      ...baseOpts,
      authMode: "oauth",
    });
    expect(oauth).not.toContain("providers.opencode-zen.retryOn429");

    const customTransport = enrichOpenCodeZenRateLimitMessage("Rate limit hit", {
      ...baseOpts,
      supportsHttpSameKeyRetry: false,
    });
    expect(customTransport).not.toContain("providers.opencode-zen.retryOn429");
  });

  test("skips non-429, non-Zen, quota/billing refusals, and already-enriched messages", () => {
    expect(enrichOpenCodeZenRateLimitMessage("Rate limit exceeded", { ...baseOpts, status: 503 }))
      .toBe("Rate limit exceeded");
    expect(enrichOpenCodeZenRateLimitMessage("Rate limit exceeded", { ...baseOpts, providerName: "openai" }))
      .toBe("Rate limit exceeded");
    expect(enrichOpenCodeZenRateLimitMessage("Overloaded", { ...baseOpts, upstreamErrorType: "server_error" }))
      .toBe("Overloaded");

    const quotaCases = [
      { message: "Rate limit exceeded", upstreamErrorCode: "insufficient_quota" },
      { message: "Billing hard limit reached", upstreamErrorType: "rate_limit_error" },
      { message: "The usage limit has been reached", upstreamErrorType: "rate_limit_error" },
      { message: "Insufficient credits for request", upstreamErrorType: "rate_limit_error" },
      { message: "Account balance depleted", upstreamErrorType: "rate_limit_error" },
    ];
    for (const item of quotaCases) {
      expect(enrichOpenCodeZenRateLimitMessage(item.message, { ...baseOpts, ...item })).toBe(item.message);
    }

    const once = enrichOpenCodeZenRateLimitMessage("Rate limit exceeded", baseOpts);
    expect(enrichOpenCodeZenRateLimitMessage(once, baseOpts)).toBe(once);
  });

  test("respects valid upstream Retry-After headers and parseable message delays without clobbering them", () => {
    const withHeader = enrichOpenCodeZenRateLimitMessage("Rate limit exceeded", {
      ...baseOpts,
      upstreamRetryAfter: "7",
    });
    expect(withHeader).toContain(OPENCODE_ZEN_OBSERVED_RPM_HINT);
    expect(withHeader).not.toContain("Try again in 15s.");

    const withZeroHeader = enrichOpenCodeZenRateLimitMessage("Rate limit exceeded", {
      ...baseOpts,
      upstreamRetryAfter: "0",
    });
    expect(withZeroHeader).not.toContain("Try again in 15s.");

    const withInvalidHeader = enrichOpenCodeZenRateLimitMessage("Rate limit exceeded", {
      ...baseOpts,
      upstreamRetryAfter: "not-a-date",
    });
    expect(withInvalidHeader).toContain("Try again in 15s.");

    for (const upstream of [
      "Rate limit exceeded. Retry-After: 5s",
      "Rate limit exceeded; resets in 4s",
      "Rate limit exceeded, try again in 6s",
    ]) {
      const enriched = enrichOpenCodeZenRateLimitMessage(upstream, baseOpts);
      expect(enriched).toContain(OPENCODE_ZEN_OBSERVED_RPM_HINT);
      expect(enriched).not.toContain("Try again in 15s.");
    }
    expect(resolveClientRetryAfter({
      status: 429,
      message: enrichOpenCodeZenRateLimitMessage("Rate limit exceeded. Retry-After: 5s", baseOpts),
      now: baseOpts.now,
    })).toBe("5");

    const unparseable = enrichOpenCodeZenRateLimitMessage("Rate limit exceeded; try again in 5 bananas", baseOpts);
    expect(unparseable).toContain("Try again in 15s.");
    expect(resolveClientRetryAfter({ status: 429, message: unparseable, now: baseOpts.now })).toBe("15");
  });
});

describe("isTransientConsoleGoUploadRejection", () => {
  const canonicalGo = JSON.stringify({
    error: {
      type: "invalid_request_error",
      param: null,
      message: "Error from provider (Console Go): Upstream request failed: [invalid_request_error] Invalid upload request.",
    },
  });
  const canonicalConsole = JSON.stringify({
    error: {
      type: "invalid_request_error",
      param: null,
      message: "Error from provider (Console): Upstream request failed: [invalid_request_error] Invalid upload request.",
    },
  });

  test.each([
    "https://opencode.ai/zen/v1/responses",
    "https://opencode.ai/zen/v1/chat/completions",
    "https://opencode.ai/zen/v1/messages",
    "https://opencode.ai/zen/go/v1/responses",
    "https://opencode.ai/zen/go/v1/chat/completions",
    "https://opencode.ai/zen/go/v1/messages",
    "https://OPENCODE.AI:443/zen/go/v1/responses",
  ])("accepts canonical Console upload refusal on %s", outboundUrl => {
    expect(isTransientConsoleGoUploadRejection({ status: 400, errorBody: canonicalGo, outboundUrl })).toBe(true);
    expect(isTransientConsoleGoUploadRejection({ status: 400, errorBody: canonicalConsole, outboundUrl })).toBe(true);
  });

  test("rejects non-canonical URLs, statuses, and altered error envelopes", () => {
    const validUrl = "https://opencode.ai/zen/go/v1/responses";
    expect(isTransientConsoleGoUploadRejection({ status: 429, errorBody: canonicalGo, outboundUrl: validUrl })).toBe(false);
    expect(isTransientConsoleGoUploadRejection({ status: 400, errorBody: undefined, outboundUrl: validUrl })).toBe(false);
    expect(isTransientConsoleGoUploadRejection({ status: 400, errorBody: "{not json", outboundUrl: validUrl })).toBe(false);
    expect(isTransientConsoleGoUploadRejection({ status: 400, errorBody: "null", outboundUrl: validUrl })).toBe(false);
    expect(isTransientConsoleGoUploadRejection({ status: 400, errorBody: JSON.stringify({ error: [] }), outboundUrl: validUrl })).toBe(false);

    for (const badUrl of [
      undefined,
      "http://opencode.ai/zen/go/v1/responses",
      "https://opencode.ai:444/zen/go/v1/responses",
      "https://user:pass@opencode.ai/zen/go/v1/responses",
      "https://opencode.ai/zen/go/v1/responses?x=1",
      "https://opencode.ai/zen/go/v1/responses#frag",
      "https://opencode.ai/zen/v1/models",
      "https://evil.example/zen/go/v1/responses",
      "not-a-url",
    ]) {
      expect(isTransientConsoleGoUploadRejection({ status: 400, errorBody: canonicalGo, outboundUrl: badUrl })).toBe(false);
    }

    const badBodies = [
      JSON.stringify({ error: { type: "invalid_request_error", param: "file", message: "Error from provider (Console Go): Upstream request failed: [invalid_request_error] Invalid upload request." } }),
      JSON.stringify({ error: { type: "server_error", param: null, message: "Error from provider (Console Go): Upstream request failed: [invalid_request_error] Invalid upload request." } }),
      JSON.stringify({ error: { type: "invalid_request_error", param: null, message: " Error from provider (Console Go): Upstream request failed: [invalid_request_error] Invalid upload request." } }),
      JSON.stringify({ error: { type: "invalid_request_error", param: null, message: "Error from provider (Console Go): Upstream request failed: [invalid_request_error] Invalid upload request. extra" } }),
    ];
    for (const errorBody of badBodies) {
      expect(isTransientConsoleGoUploadRejection({ status: 400, errorBody, outboundUrl: validUrl })).toBe(false);
    }
  });
});
