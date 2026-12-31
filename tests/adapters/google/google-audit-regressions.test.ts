import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as retry from "../../../src/lib/upstream-retry";
import { createGoogleAdapter as createGoogleAdapterProduction } from "../../../src/adapters/google";
import {
  extractGoogleRetryAfterSeconds,
  hasGoogle429BodyRetryEvidence,
  isQuotaExhaustedBody,
  safeAntigravityHttpErrorMessage,
  safeVertexHttpErrorMessage,
} from "../../../src/adapters/google-errors";
import { fetchAntigravityWithRetry, fetchVertexWithRetry } from "../../../src/adapters/google-http";
import {
  compileGoogleWireBody,
  repairGoogleInvalidRequestBodyWithReport,
} from "../../../src/adapters/google-wire-compiler";
import { sanitizeGeminiToolParameters } from "../../../src/adapters/google-tool-schema";
import { vertexTruncationErrorEvent } from "../../../src/adapters/google-truncation";
import { sanitizeAntigravityClaudeSignatures } from "../../../src/adapters/google-antigravity-wire";
import {
  __resetAntigravityReplayCache,
  applyAntigravityReplay,
  observeAntigravityReplay,
} from "../../../src/adapters/google-antigravity-replay";
import { adapterFailureFromMessage } from "../../../src/lib/errors";
import { providerFailureDetailOf } from "../../../src/lib/failure-detail";
import type { AdapterRequest } from "../../../src/adapters/base";
import type { AdapterEvent, OcxProviderConfig } from "../../../src/types";
import { createTestTranslatorBudget, withTestTranslatorBudget } from "../../helpers/translator-budget";

const createGoogleAdapter = (...args: Parameters<typeof createGoogleAdapterProduction>) =>
  withTestTranslatorBudget(createGoogleAdapterProduction(...args));

const aiStudioProvider: OcxProviderConfig = {
  adapter: "google",
  baseUrl: "https://generativelanguage.googleapis.com",
  apiKey: "fixture-key",
  authMode: "key",
  googleMode: "ai-studio",
};

const vertexProvider: OcxProviderConfig = {
  adapter: "google",
  baseUrl: "https://aiplatform.googleapis.com",
  apiKey: "fixture-key",
  authMode: "key",
  googleMode: "vertex",
  project: "proj-test",
  location: "us-central1",
};

const request: AdapterRequest = {
  url: "https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/google/models/gemini-3-pro:streamGenerateContent?alt=sse",
  method: "POST",
  headers: { "content-type": "application/json" },
  body: "{}",
};

const ERROR_INFO = "type.googleapis.com/google.rpc.ErrorInfo";
const RETRY_INFO = "type.googleapis.com/google.rpc.RetryInfo";

function sseResponse(chunks: unknown[]): Response {
  const body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function collectStream(provider: OcxProviderConfig, response: Response): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  for await (const event of createGoogleAdapter(provider).parseStream(response)) events.push(event);
  return events;
}

let waitSpy: ReturnType<typeof spyOn> | undefined;
afterEach(() => {
  waitSpy?.mockRestore();
  waitSpy = undefined;
  __resetAntigravityReplayCache();
});

describe("Google DEADLINE_EXCEEDED, 503/504, and array-rooted error classification", () => {
  test("DEADLINE_EXCEEDED with 'Deadline expired' wording classifies as deadline exceeded (504), not authentication failed", () => {
    const body = JSON.stringify({
      error: {
        code: 504,
        status: "DEADLINE_EXCEEDED",
        message: "Deadline expired before operation could complete.",
      },
    });
    const message = safeVertexHttpErrorMessage(504, body);
    expect(message).toBe("Vertex AI deadline exceeded: Deadline expired before operation could complete.");
    expect(adapterFailureFromMessage(message)).toMatchObject({
      httpStatus: 504,
      error: { type: "server_error", code: "upstream_server_error" },
    });
  });

  test("bare HTTP 504 and non-504 DEADLINE_EXCEEDED classify as deadline exceeded", () => {
    expect(safeVertexHttpErrorMessage(504, "")).toBe("Vertex AI deadline exceeded: HTTP 504");
    const body = JSON.stringify({
      error: { code: 500, status: "DEADLINE_EXCEEDED", message: "The operation was cancelled." },
    });
    expect(safeAntigravityHttpErrorMessage(500, body)).toBe("Antigravity deadline exceeded: The operation was cancelled.");
    expect(safeVertexHttpErrorMessage(400, JSON.stringify({
      error: { code: 400, status: "DEADLINE_EXCEEDED", message: "Upstream call aborted" },
    }))).toBe("Vertex AI deadline exceeded: Upstream call aborted");
  });

  test("503 UNAVAILABLE mentioning 'expired' stays server overloaded instead of authentication failed", () => {
    const body = JSON.stringify({
      error: { code: 503, status: "UNAVAILABLE", message: "Backend connection expired while waiting." },
    });
    expect(safeVertexHttpErrorMessage(503, body)).toBe("Vertex AI server overloaded: Backend connection expired while waiting.");
  });

  test("unwraps array-rooted streaming error payloads for classification and quota checks", () => {
    const quotaArray = JSON.stringify([{
      error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "You have exceeded your current quota." },
    }]);
    expect(safeVertexHttpErrorMessage(429, quotaArray)).toBe("Vertex AI quota exhausted: You have exceeded your current quota.");
    expect(isQuotaExhaustedBody(quotaArray)).toBe(true);

    const unavailableArray = JSON.stringify([{
      error: { code: 503, status: "UNAVAILABLE", message: "Model overloaded" },
    }]);
    expect(safeAntigravityHttpErrorMessage(503, unavailableArray)).toBe("Antigravity server overloaded: Model overloaded");

    const deadlineArray = JSON.stringify([{
      error: { code: 504, status: "DEADLINE_EXCEEDED", message: "Deadline expired before operation could complete." },
    }]);
    expect(safeVertexHttpErrorMessage(504, deadlineArray)).toBe("Vertex AI deadline exceeded: Deadline expired before operation could complete.");

    const invalidArgArray = JSON.stringify([{
      error: { code: 400, status: "INVALID_ARGUMENT", message: "quota configuration invalid" },
    }]);
    expect(isQuotaExhaustedBody(invalidArgArray)).toBe(false);
  });

  test("hasGoogle429BodyRetryEvidence unwraps array-rooted bodies and Go-style retry durations", () => {
    const arrayReason = JSON.stringify([{
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "Try again shortly.",
        details: [{ "@type": ERROR_INFO, reason: "RATE_LIMIT_EXCEEDED" }],
      },
    }]);
    expect(hasGoogle429BodyRetryEvidence(arrayReason)).toBe(true);

    const zeroMs = JSON.stringify({
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "Try again shortly.",
        details: [{ "@type": RETRY_INFO, retryDelay: "0ms" }],
      },
    });
    expect(hasGoogle429BodyRetryEvidence(zeroMs)).toBe(true);

    const compoundReset = JSON.stringify({
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "Try again shortly.",
        details: [{ "@type": ERROR_INFO, metadata: { quotaResetDelay: "1m30s" } }],
      },
    });
    expect(hasGoogle429BodyRetryEvidence(compoundReset)).toBe(true);
    expect(extractGoogleRetryAfterSeconds(compoundReset)).toBe("90");

    const badDuration = JSON.stringify({
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "Request rejected.",
        details: [{ "@type": RETRY_INFO, retryDelay: "-5s" }],
      },
    });
    expect(hasGoogle429BodyRetryEvidence(badDuration)).toBe(false);
  });
});

describe("Google HTTP retry on array-rooted 429 and body RetryInfo for 503/504", () => {
  test("retries array-rooted streaming 429 with structured RATE_LIMIT_EXCEEDED reason", async () => {
    waitSpy = spyOn(retry, "sleepWithAbort").mockImplementation(async () => {});
    const array429 = JSON.stringify([{
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "Try again shortly.",
        details: [{ "@type": ERROR_INFO, reason: "RATE_LIMIT_EXCEEDED" }],
      },
    }]);
    const responses = [new Response(array429, { status: 429 }), new Response("ok", { status: 200 })];
    let sends = 0;
    const res = await fetchVertexWithRetry(request, {
      executor: (async () => { sends++; return responses.shift()!; }) as typeof fetch,
    });
    expect(res.status).toBe(200);
    expect(sends).toBe(2);
  });

  test("honors body-only RetryInfo.retryDelay on 503 UNAVAILABLE and 504 DEADLINE_EXCEEDED", async () => {
    for (const [status, enumStatus] of [[503, "UNAVAILABLE"], [504, "DEADLINE_EXCEEDED"]] as const) {
      const slept: number[] = [];
      waitSpy?.mockRestore();
      waitSpy = spyOn(retry, "sleepWithAbort").mockImplementation(async (ms: number) => { slept.push(ms); });
      const body = JSON.stringify({
        error: {
          code: status,
          status: enumStatus,
          message: "Temporary upstream failure",
          details: [{ "@type": RETRY_INFO, retryDelay: "4s" }],
        },
      });
      const responses = [new Response(body, { status }), new Response("ok", { status: 200 })];
      const res = await fetchVertexWithRetry(request, {
        executor: (async () => responses.shift()!) as typeof fetch,
      });
      expect(res.status).toBe(200);
      expect(slept).toHaveLength(1);
      expect(slept[0]!).toBeGreaterThanOrEqual(4_000);
    }
  });

  test("503 with body RetryInfo past ceiling aborts retries and exposes Retry-After", async () => {
    waitSpy = spyOn(retry, "sleepWithAbort").mockImplementation(async () => {});
    const body = JSON.stringify({
      error: {
        code: 503,
        status: "UNAVAILABLE",
        message: "Service overloaded",
        details: [{ "@type": RETRY_INFO, retryDelay: "180s" }],
      },
    });
    let sends = 0;
    const res = await fetchAntigravityWithRetry(request, {
      executor: (async () => { sends++; return new Response(body, { status: 503 }); }) as typeof fetch,
    });
    expect(sends).toBe(1);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("180");
    expect(await res.text()).toContain("Antigravity server overloaded");
  });
});

describe("Google wire compiler and tool schema edge cases", () => {
  test("compiles, deduplicates, and drops blank entries in toolConfig.allowedFunctionNames", () => {
    const compiled = compileGoogleWireBody({
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      tools: [{
        functionDeclarations: [{
          name: "mcp.search/docs",
          parameters: { type: "object", properties: { q: { type: "string" } } },
        }],
      }],
      toolConfig: {
        functionCallingConfig: {
          mode: "any",
          allowedFunctionNames: ["mcp.search/docs", "", "mcp.search/docs", "other.tool:v1"],
        },
      },
    });
    const fcc = (compiled.body.toolConfig as { functionCallingConfig: { mode: string; allowedFunctionNames: string[] } }).functionCallingConfig;
    expect(fcc.mode).toBe("ANY");
    expect(fcc.allowedFunctionNames).toHaveLength(2);
    for (const wireName of fcc.allowedFunctionNames) {
      expect(wireName).toMatch(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/);
    }
    expect(compiled.restoreToolName(fcc.allowedFunctionNames[0]!)).toBe("mcp.search/docs");
    expect(compiled.restoreToolName(fcc.allowedFunctionNames[1]!)).toBe("other.tool:v1");
  });

  test("trims thinkingLevel and strips thinkingConfig on thinkingBudget INVALID_ARGUMENT repair", () => {
    const compiled = compileGoogleWireBody({
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      generationConfig: { thinkingConfig: { thinkingLevel: "  HIGH  ", includeThoughts: true } },
    });
    expect((compiled.body.generationConfig as { thinkingConfig: unknown }).thinkingConfig)
      .toEqual({ thinkingLevel: "high", includeThoughts: true });

    const repaired = repairGoogleInvalidRequestBodyWithReport(
      JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        generationConfig: { thinkingConfig: { thinkingBudget: 2048 } },
      }),
      'Invalid JSON payload received. Unknown name "thinking_budget" is not supported',
    );
    expect(repaired).toBeDefined();
    expect(JSON.parse(repaired!.body).generationConfig).toBeUndefined();
  });

  test("resolves local $ref segments containing percent-encoded slashes (%2F) without splitting", () => {
    const out = sanitizeGeminiToolParameters({
      type: "object",
      properties: {
        "a/b": { type: "object", properties: { leaf: { type: "integer" } }, required: ["leaf"] },
        nested: { $ref: "#/properties/a%2Fb/properties/leaf" },
        viaDef: { $ref: "#/$defs/ns%2Fitem/properties/id" },
      },
      $defs: {
        "ns/item": { type: "object", properties: { id: { type: "string" } } },
      },
    });
    const props = out.properties as Record<string, unknown>;
    expect(props.nested).toEqual({ type: "integer" });
    expect(props.viaDef).toEqual({ type: "string" });
  });
});

describe("Google streaming inline errors, thought signatures, truncation, and budget guards", () => {
  test("inline stream and buffered errors preserve RPC status when message is missing or non-string", async () => {
    const streamMissingMsg = await collectStream(aiStudioProvider, sseResponse([
      { error: { code: 504, status: "DEADLINE_EXCEEDED" } },
    ]));
    expect(streamMissingMsg).toEqual([{ type: "error", message: "DEADLINE_EXCEEDED" }]);
    expect(providerFailureDetailOf(streamMissingMsg[0]!)?.type).toBe("DEADLINE_EXCEEDED");

    const streamNonStringMsg = await collectStream(aiStudioProvider, sseResponse([
      { error: { message: 503, status: "UNAVAILABLE" } },
    ]));
    expect(streamNonStringMsg).toEqual([{ type: "error", message: "UNAVAILABLE" }]);

    const bufferedArrayErr = await createGoogleAdapter(aiStudioProvider).parseResponse!(
      new Response(JSON.stringify({ error: [{ status: "RESOURCE_EXHAUSTED" }] }), { status: 200 }),
    );
    expect(bufferedArrayErr).toEqual([{ type: "error", message: "RESOURCE_EXHAUSTED" }]);

    const bufferedStringErr = await createGoogleAdapter(aiStudioProvider).parseResponse!(
      new Response(JSON.stringify({ error: "Service overloaded" }), { status: 200 }),
    );
    expect(bufferedStringErr).toEqual([{ type: "error", message: "Service overloaded" }]);
  });

  test("empty thoughtSignature falls back to thought_signature across stream, buffered, and replay cache", async () => {
    const sig = "RealSignaturePayloadBase64URL_0123456789";
    const part = {
      functionCall: { name: "lookup", args: { q: "x" } },
      thoughtSignature: "",
      thought_signature: sig,
    };

    const streamEvents = await collectStream(aiStudioProvider, sseResponse([
      { candidates: [{ content: { parts: [part] }, finishReason: "STOP" }] },
    ]));
    const streamCall = streamEvents.find(e => e.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    expect(streamCall.providerMetadata?.google?.thoughtSignature).toBe(sig);

    const bufferedEvents = await createGoogleAdapter(aiStudioProvider).parseResponse!(
      Response.json({ candidates: [{ content: { parts: [part] }, finishReason: "STOP" }] }),
    );
    const bufferedCall = bufferedEvents.find(e => e.type === "tool_call_start") as Extract<AdapterEvent, { type: "tool_call_start" }>;
    expect(bufferedCall.providerMetadata?.google?.thoughtSignature).toBe(sig);

    observeAntigravityReplay("gemini-3-pro", "sess-fallback", [part]);
    const replayed: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
      { role: "model", parts: [{ functionCall: { name: "lookup", args: { q: "x" } } }] },
    ];
    applyAntigravityReplay("gemini-3-pro", "sess-fallback", replayed);
    expect(replayed[0]!.parts[0]!.thoughtSignature).toBe(sig);
  });

  test("sanitizeAntigravityClaudeSignatures tolerates null entries in parts", () => {
    const contents = [
      { role: "user", parts: [null, { text: "hi", thoughtSignature: "sig" }] },
      { role: "model", parts: [null, { thought: true, text: "unsigned" }, { thought: true, text: "signed", thoughtSignature: "valid-sig" }] },
    ];
    sanitizeAntigravityClaudeSignatures(contents);
    expect((contents[0]!.parts[1] as Record<string, unknown>).thoughtSignature).toBeUndefined();
    expect(contents[1]!.parts).toEqual([null, { thought: true, text: "signed", thoughtSignature: "valid-sig" }]);
  });

  test("MALFORMED_FUNCTION_CALL after visible text fails closed without replaySafeBeforeOutput", async () => {
    const directEvent = vertexTruncationErrorEvent("MALFORMED_FUNCTION_CALL", 0, undefined, "Vertex AI", true);
    expect(directEvent).toMatchObject({ type: "error", status: 502 });
    expect(directEvent).not.toHaveProperty("replaySafeBeforeOutput");

    const streamEvents = await collectStream(vertexProvider, sseResponse([
      { candidates: [{ content: { parts: [{ text: "Checking now..." }] } }] },
      { candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL" }] },
    ]));
    const streamLast = streamEvents.at(-1)!;
    expect(streamLast).toMatchObject({ type: "error", status: 502 });
    expect(streamLast).not.toHaveProperty("replaySafeBeforeOutput");

    const bufferedEvents = await createGoogleAdapter(vertexProvider).parseResponse!(
      Response.json({
        candidates: [{ content: { parts: [{ text: "Checking now..." }] }, finishReason: "MALFORMED_FUNCTION_CALL" }],
      }),
    );
    const bufferedLast = bufferedEvents.at(-1)!;
    expect(bufferedLast).toMatchObject({ type: "error", status: 502 });
    expect(bufferedLast).not.toHaveProperty("replaySafeBeforeOutput");
  });

  test("parseResponse releases retained bytes and returns translation_buffer_limit on budget overflow", async () => {
    const adapter = createGoogleAdapterProduction(aiStudioProvider);
    const payload = JSON.stringify({
      candidates: [{ content: { parts: [{ text: "x".repeat(512) }] }, finishReason: "STOP" }],
    });
    const budget = createTestTranslatorBudget({ maxTurnBytes: 128 });
    const events = await adapter.parseResponse!(new Response(payload, { status: 200 }), budget);
    expect(events).toEqual([expect.objectContaining({
      type: "error",
      status: 502,
      code: "translation_buffer_limit",
    })]);
    expect(budget.snapshot().currentBytes).toBe(0);
    expect(budget.snapshot().overflows).toBeGreaterThan(0);
  });
});

describe("Google token accounting across missing, zero, and partial usageMetadata", () => {
  test("stream merges partial usageMetadata chunks without wiping earlier prompt, cached, or thoughts counts", async () => {
    const events = await collectStream(aiStudioProvider, sseResponse([
      {
        candidates: [{ content: { parts: [{ thought: true, text: "thinking" }] } }],
        usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, thoughtsTokenCount: 12 },
      },
      {
        candidates: [{ content: { parts: [{ text: "answer" }] }, finishReason: "STOP" }],
        usageMetadata: { candidatesTokenCount: 25 },
      },
    ]));
    expect(events.at(-1)).toEqual({
      type: "done",
      usage: { inputTokens: 100, outputTokens: 37, cachedInputTokens: 40, reasoningOutputTokens: 12 },
    });
  });

  test("explicit zero counts override earlier values and survive on both stream and buffered paths", async () => {
    const streamEvents = await collectStream(aiStudioProvider, sseResponse([
      {
        candidates: [{ content: { parts: [{ text: "hi" }] } }],
        usageMetadata: { promptTokenCount: 50, cachedContentTokenCount: 10, thoughtsTokenCount: 5 },
      },
      {
        candidates: [{ finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 8, cachedContentTokenCount: 0, thoughtsTokenCount: 0 },
      },
    ]));
    expect(streamEvents.at(-1)).toEqual({
      type: "done",
      usage: { inputTokens: 50, outputTokens: 8, cachedInputTokens: 0, reasoningOutputTokens: 0 },
    });

    const allZeros = {
      candidates: [{ content: { parts: [{ text: "" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0, cachedContentTokenCount: 0 },
    };
    const bufferedZero = await createGoogleAdapter(aiStudioProvider).parseResponse!(Response.json(allZeros));
    expect(bufferedZero.at(-1)).toEqual({
      type: "done",
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0 },
    });
  });

  test("empty or invalid usageMetadata does not clobber valid usage or forge a terminal signal", async () => {
    const truncated = await collectStream(aiStudioProvider, sseResponse([
      { candidates: [{ content: { parts: [{ text: "partial" }] } }], usageMetadata: {} },
    ]));
    expect(truncated.at(-1)).toEqual({
      type: "error",
      message: "upstream stream ended without a terminal signal — possible truncation",
    });

    const preserved = await collectStream(aiStudioProvider, sseResponse([
      {
        candidates: [{ content: { parts: [{ text: "ok" }] } }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 6, thoughtsTokenCount: 3, cachedContentTokenCount: 4 },
      },
      {
        candidates: [{ finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: -1, candidatesTokenCount: "bad" },
      },
    ]));
    expect(preserved.at(-1)).toEqual({
      type: "done",
      usage: { inputTokens: 20, outputTokens: 9, cachedInputTokens: 4, reasoningOutputTokens: 3 },
    });
  });

  test("buffered response handles missing and thoughts-only usageMetadata cleanly", async () => {
    const missing = await createGoogleAdapter(aiStudioProvider).parseResponse!(
      Response.json({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }),
    );
    expect(missing.at(-1)).toEqual({ type: "done", usage: undefined });

    const thoughtsOnly = await createGoogleAdapter(aiStudioProvider).parseResponse!(
      Response.json({
        candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        usageMetadata: { thoughtsTokenCount: 9 },
      }),
    );
    expect(thoughtsOnly.at(-1)).toEqual({
      type: "done",
      usage: { inputTokens: 0, outputTokens: 9, reasoningOutputTokens: 9 },
    });
  });
});
