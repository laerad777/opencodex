import { describe, expect, test } from "bun:test";
import { createAnthropicAdapter } from "../../../src/adapters/anthropic";
import { sniffImageDimensions } from "../../../src/adapters/anthropic-image-guard";
import {
  enterImageDecode,
  IMAGE_NORMALIZE_CONCURRENCY,
} from "../../../src/adapters/anthropic-image-normalize";
import { adapterFailureFromEvent } from "../../../src/bridge/internal";
import { anthropicFailedStatus, anthropicUsage, responsesSseToAnthropicSse } from "../../../src/claude/outbound";
import { clearableDeadline } from "../../../src/lib/abort";
import { createTranslatorBudget } from "../../../src/lib/translator-budget";
import { clearKeyCooldowns } from "../../../src/providers/key-failover";
import { fetchWithHeaderDeadline, handleClaudeMessages } from "../../../src/server/claude-messages";
import type { AdapterEvent, OcxConfig, OcxProviderConfig } from "../../../src/types";
import { acquireOwnedSpendHome } from "../../helpers/owned-spend-home";

const provider: OcxProviderConfig = {
  adapter: "anthropic",
  baseUrl: "https://api.anthropic.com",
  authMode: "key",
  apiKey: "synthetic-test-key",
};

const encoder = new TextEncoder();

function sseFrame(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function byteStream(wire: string, chunkSizes: number[]): ReadableStream<Uint8Array> {
  const bytes = encoder.encode(wire);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let offset = 0;
      let idx = 0;
      while (offset < bytes.byteLength) {
        const size = chunkSizes[idx % chunkSizes.length]!;
        controller.enqueue(bytes.subarray(offset, Math.min(bytes.byteLength, offset + size)));
        offset += size;
        idx++;
      }
      controller.close();
    },
  });
}

async function collectAdapterStream(
  response: Response,
  budget = createTranslatorBudget(),
  overrideProvider = provider,
): Promise<{ events: AdapterEvent[]; snapshot: ReturnType<typeof budget.snapshot> }> {
  const adapter = createAnthropicAdapter(overrideProvider);
  const events: AdapterEvent[] = [];
  try {
    for await (const event of adapter.parseStream(response, budget)) events.push(event);
    return { events, snapshot: budget.snapshot() };
  } finally {
    budget.dispose();
  }
}

describe("Anthropic adapter error classification and usage preservation", () => {
  test.each([
    ["overloaded_error", "Capacity full", 529, "overloaded_error"],
    ["rate_limit_error", "Slow down", 429, undefined],
    ["timeout_error", "Upstream closed", 504, undefined],
    ["request_too_large", "Body too big", 413, undefined],
    ["authentication_error", "Bad key", 401, undefined],
    ["permission_error", "Blocked", 403, undefined],
    ["not_found_error", "Missing model", 404, undefined],
    ["invalid_request_error", "Bad param", 400, undefined],
    ["billing_error", "No balance", 402, undefined],
    ["conflict_error", "State mismatch", 409, undefined],
  ] as const)("parseStream infers HTTP status for %s without message keywords", async (errorType, message, expectedStatus, expectedCode) => {
    const wire = sseFrame("error", { type: "error", error: { type: errorType, message } });
    const { events, snapshot } = await collectAdapterStream(new Response(wire));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "error",
      errorType,
      status: expectedStatus,
      message,
      ...(expectedCode ? { code: expectedCode } : {}),
    });
    expect(snapshot).toMatchObject({ currentBytes: 0, activeCalls: 0 });

    const failure = adapterFailureFromEvent(events[0] as Extract<AdapterEvent, { type: "error" }>);
    expect(failure.httpStatus).toBe(expectedStatus);
    expect(failure.error.type).toBe(errorType);
    if (errorType === "overloaded_error") {
      expect(anthropicFailedStatus({ ...failure.error }, failure.error.message)).toBe(503);
    }
  });

  test("parseStream and parseResponse preserve explicit status and accumulated usage on mid-stream errors", async () => {
    const wire = [
      sseFrame("message_start", {
        type: "message_start",
        message: {
          usage: {
            input_tokens: 120,
            cache_creation_input_tokens: 40,
            cache_read_input_tokens: 300,
            output_tokens: 1,
          },
        },
      }),
      sseFrame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      sseFrame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } }),
      sseFrame("message_delta", { type: "message_delta", delta: {}, usage: { output_tokens: 18 } }),
      sseFrame("error", { type: "error", error: { type: "overloaded_error", status: 503, message: "Temporarily busy" } }),
    ].join("");

    const { events } = await collectAdapterStream(new Response(wire));
    const err = events.at(-1);
    expect(err).toEqual({
      type: "error",
      errorType: "overloaded_error",
      code: "overloaded_error",
      status: 503,
      message: "Temporarily busy",
      usage: {
        inputTokens: 460,
        outputTokens: 18,
        cachedInputTokens: 300,
        cacheReadInputTokens: 300,
        cacheCreationInputTokens: 40,
      },
    });

    const adapter = createAnthropicAdapter(provider);
    const budget = createTranslatorBudget();
    try {
      const buffered = await adapter.parseResponse!(Response.json({
        type: "error",
        error: { type: "overloaded_error", message: "Busy" },
        usage: { input_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 10, output_tokens: 4 },
      }), budget);
      expect(buffered).toEqual([{
        type: "error",
        errorType: "overloaded_error",
        code: "overloaded_error",
        status: 529,
        message: "Busy",
        usage: {
          inputTokens: 80,
          outputTokens: 4,
          cachedInputTokens: 20,
          cacheReadInputTokens: 20,
          cacheCreationInputTokens: 10,
        },
      }]);
    } finally {
      budget.dispose();
    }
  });

  test("parseStream preserves prior usage on malformed tool_use arguments and buffer overflow", async () => {
    const usage = { input_tokens: 90, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: 2 };
    const malformedWire = [
      sseFrame("message_start", { type: "message_start", message: { usage } }),
      sseFrame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_m", name: "run" } }),
      sseFrame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{broken" } }),
      sseFrame("content_block_stop", { type: "content_block_stop", index: 0 }),
    ].join("");
    const malformed = await collectAdapterStream(new Response(malformedWire));
    expect(malformed.events.at(-1)).toMatchObject({
      type: "error",
      usage: { inputTokens: 105, outputTokens: 2, cachedInputTokens: 10, cacheReadInputTokens: 10, cacheCreationInputTokens: 5 },
    });
    expect(malformed.snapshot).toMatchObject({ currentBytes: 0, activeCalls: 0 });

    const overflowWire = [
      sseFrame("message_start", { type: "message_start", message: { usage } }),
      sseFrame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_o", name: "run" } }),
      sseFrame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"a":"0123456789"}' } }),
    ].join("");
    const overflow = await collectAdapterStream(new Response(overflowWire), createTranslatorBudget({ maxCallArgumentBytes: 8 }));
    expect(overflow.events.at(-1)).toMatchObject({
      type: "error",
      code: "translation_buffer_limit",
      usage: { inputTokens: 105, outputTokens: 2, cachedInputTokens: 10, cacheReadInputTokens: 10, cacheCreationInputTokens: 5 },
    });
    expect(overflow.snapshot).toMatchObject({ currentBytes: 0, activeCalls: 0, overflows: 1 });
  });

  test("anthropicFailedStatus ignores non-HTTP numeric statuses", () => {
    for (const invalidStatus of [0, 200, 1.5, 999, Number.NaN]) {
      expect(anthropicFailedStatus({ status: invalidStatus, type: "rate_limit_error" }, "slow down")).toBe(429);
      expect(anthropicFailedStatus({ status: invalidStatus, type: "server_error", code: "server_is_overloaded" }, "busy")).toBe(503);
    }
    expect(anthropicFailedStatus({ status: 529, type: "overloaded_error" }, "busy")).toBe(529);
  });
});

describe("Anthropic SSE chunking, UTF-8 boundaries, and token accounting", () => {
  test("decodes split multi-byte UTF-8, split CRLF, and split event/data lines without corruption", async () => {
    const cjk = "안녕하세요 한글 테스트";
    const emoji = "🚀🎉🧪";
    const rawFrames = [
      `event: message_start\r\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          usage: {
            input_tokens: 200,
            cache_creation_input_tokens: 50,
            cache_read_input_tokens: 750,
            output_tokens: 1,
          },
        },
      })}\r\n\r\n`,
      `: keepalive\r\n\r\n`,
      `event:content_block_start\r\ndata:${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } })}\r\n\r\n`,
      `event: content_block_delta\r\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: cjk } })}\r\n\r\n`,
      `event: content_block_stop\r\ndata: {"type":"content_block_stop","index":0}\r\n\r\n`,
      `event: content_block_start\r\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } })}\r\n\r\n`,
      `event: content_block_delta\r\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: `${cjk} ${emoji}` } })}\r\n\r\n`,
      `event: content_block_stop\r\ndata: {"type":"content_block_stop","index":1}\r\n\r\n`,
      `event: content_block_start\r\ndata: ${JSON.stringify({ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_utf8", name: "echo" } })}\r\n\r\n`,
      `event: content_block_delta\r\ndata: ${JSON.stringify({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: `{"msg":"${cjk}${emoji}"}` } })}\r\n\r\n`,
      `event: content_block_stop\r\ndata: {"type":"content_block_stop","index":2}\r\n\r\n`,
      `event: message_delta\r\ndata: ${JSON.stringify({ type: "message_delta", delta: {}, usage: { output_tokens: 12 } })}\r\n\r\n`,
      `event: message_delta\r\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 29 } })}\r\n\r\n`,
      `event: message_stop\r\ndata: {"type":"message_stop"}\r\n\r\n`,
    ].join("");

    const { events, snapshot } = await collectAdapterStream(
      new Response(byteStream(rawFrames, [1, 2, 1, 3, 5]), { headers: { "content-type": "text/event-stream" } }),
    );
    expect(events.filter(e => e.type === "thinking_delta").map(e => e.thinking).join("")).toBe(cjk);
    expect(events.filter(e => e.type === "text_delta").map(e => e.text).join("")).toBe(`${cjk} ${emoji}`);
    expect(events.filter(e => e.type === "tool_call_delta").map(e => e.arguments).join("")).toBe(`{"msg":"${cjk}${emoji}"}`);
    expect(events.at(-1)).toEqual({
      type: "done",
      stopReason: "tool_use",
      usage: {
        inputTokens: 1000,
        outputTokens: 29,
        cachedInputTokens: 750,
        cacheReadInputTokens: 750,
        cacheCreationInputTokens: 50,
      },
    });
    expect(snapshot).toMatchObject({ currentBytes: 0, activeCalls: 0 });
  });

  test("unclosed tool_use followed by another content_block_start releases prior budget call", async () => {
    const wire = [
      sseFrame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_leaked", name: "first" } }),
      sseFrame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"a":1}' } }),
      sseFrame("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_second", name: "second" } }),
      sseFrame("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"b":2}' } }),
      sseFrame("content_block_stop", { type: "content_block_stop", index: 1 }),
      sseFrame("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } }),
      sseFrame("message_stop", { type: "message_stop" }),
    ].join("");

    const { events, snapshot } = await collectAdapterStream(new Response(wire));
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use" });
    expect(snapshot).toEqual({ currentBytes: 0, highWaterBytes: expect.any(Number), activeCalls: 0, overflows: 0 });
  });

  test("responsesSseToAnthropicSse preserves split multi-byte UTF-8 and subtracts both cache buckets", async () => {
    const text = "한글 🚀 끝";
    const upstream = [
      `event: response.created\ndata: ${JSON.stringify({ response: { id: "resp_u", status: "in_progress" } })}\n\n`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ delta: text })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({
        response: {
          status: "completed",
          usage: {
            input_tokens: 500,
            output_tokens: 45,
            input_tokens_details: { cached_tokens: 300, cache_write_tokens: 80 },
          },
        },
      })}\n\n`,
    ].join("");
    const budget = createTranslatorBudget();
    try {
      const out = await new Response(responsesSseToAnthropicSse(byteStream(upstream, [1, 2, 1]), "claude-test", {
        translatorBudget: budget,
        pingIntervalMs: 0,
      })).text();
      expect(out).toContain(text);
      expect(out).toContain('"input_tokens":120');
      expect(out).toContain('"output_tokens":45');
      expect(out).toContain('"cache_read_input_tokens":300');
      expect(out).toContain('"cache_creation_input_tokens":80');
      expect(out).toContain("event: message_stop");
    } finally {
      budget.dispose();
    }

    expect(anthropicUsage({
      input_tokens: 50,
      output_tokens: 10,
      input_tokens_details: { cached_tokens: 40, cache_write_tokens: 30 },
    })).toEqual({
      input_tokens: 0,
      output_tokens: 10,
      cache_read_input_tokens: 40,
      cache_creation_input_tokens: 30,
    });
  });
});

describe("Claude Messages 429/503/529 Retry-After parsing and AbortSignal cleanup", () => {
  async function invokeTranslatedError(status: number, headers: Record<string, string>, body: Record<string, unknown>) {
    const release = acquireOwnedSpendHome();
    clearKeyCooldowns();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json(body, { status, headers })) as typeof fetch;
    const config = {
      defaultProvider: "fixture",
      providers: {
        fixture: {
          adapter: "openai-responses",
          authMode: "key",
          proxy: "direct",
          baseUrl: "https://responses.invalid/v1",
          apiKey: "synthetic-key",
          models: ["test-model"],
          transientRetry: { maxAttempts: 1 },
          transientRetryOn5xx: { attempts: 1 },
        },
      },
    } as unknown as OcxConfig;
    try {
      const response = await handleClaudeMessages(
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "fixture/test-model",
            max_tokens: 16,
            stream: false,
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
        config,
        { model: "", provider: "" },
      );
      return { status: response.status, headers: response.headers, body: await response.json() as Record<string, unknown> };
    } finally {
      globalThis.fetch = originalFetch;
      clearKeyCooldowns();
      release();
    }
  }

  test("handles 429 Retry-After seconds, fractions, zero, future HTTP-date, past HTTP-date, and invalid fallback", async () => {
    const futureDate = new Date(Date.now() + 45_000).toUTCString();
    const pastDate = "Wed, 21 Oct 2015 07:28:00 GMT";
    const body = { error: { type: "rate_limit_error", message: "Rate limit exceeded" } };

    const intSec = await invokeTranslatedError(429, { "retry-after": "17" }, body);
    expect(intSec.status).toBe(429);
    expect(intSec.headers.get("retry-after")).toBe("17");

    const fracSec = await invokeTranslatedError(429, { "retry-after": "0.25" }, body);
    expect(fracSec.headers.get("retry-after")).toBe("1");

    const zeroFloat = await invokeTranslatedError(429, { "retry-after": "0.0" }, body);
    expect(zeroFloat.headers.get("retry-after")).toBe("0");

    const future = await invokeTranslatedError(429, { "retry-after": futureDate }, body);
    const futureSec = Number(future.headers.get("retry-after"));
    expect(futureSec).toBeGreaterThanOrEqual(40);
    expect(futureSec).toBeLessThanOrEqual(46);

    const past = await invokeTranslatedError(429, { "retry-after": pastDate }, body);
    expect(past.headers.get("retry-after")).toBe("0");

    const invalid = await invokeTranslatedError(429, { "retry-after": "not-a-date" }, body);
    expect(invalid.headers.get("retry-after")).toBe("2");
  });

  test("maps 503 and 529 overloaded responses with Retry-After fallback and respects x-should-retry veto", async () => {
    const from503 = await invokeTranslatedError(503, {}, { error: { message: "Service unavailable" } });
    expect(from503.status).toBe(529);
    expect(from503.headers.get("retry-after")).toBe("2");
    expect((from503.body.error as { type: string }).type).toBe("overloaded_error");

    const from529 = await invokeTranslatedError(529, {}, { error: { type: "overloaded_error", message: "Overloaded" } });
    expect(from529.status).toBe(529);
    expect(from529.headers.get("retry-after")).toBe("2");
    expect((from529.body.error as { type: string }).type).toBe("overloaded_error");

    const veto529 = await invokeTranslatedError(
      529,
      { "x-should-retry": "false", "retry-after": "15" },
      { error: { type: "overloaded_error", message: "Overloaded" } },
    );
    expect(veto529.status).toBe(529);
    expect(veto529.headers.get("retry-after")).toBeNull();
    expect(veto529.headers.get("x-should-retry")).toBe("false");
  });

  test("fetchWithHeaderDeadline cleans up deadline on pre-aborted and mid-flight parent abort", async () => {
    const cleared: number[] = [];
    const factory: typeof clearableDeadline = (timeoutMs, parent) => {
      const real = clearableDeadline(timeoutMs, parent);
      return { ...real, clear: () => { cleared.push(timeoutMs); real.clear(); } };
    };

    const pre = new AbortController();
    pre.abort(new Error("already gone"));
    let called = 0;
    const preRes = await fetchWithHeaderDeadline(
      "https://example.invalid/v1/messages",
      { method: "POST" },
      5_000,
      pre.signal,
      factory,
      (async () => { called++; return new Response("ok"); }) as unknown as typeof fetch,
    );
    expect(preRes.kind).toBe("error");
    expect(called).toBe(0);
    expect(cleared).toEqual([5_000]);

    const mid = new AbortController();
    const pending = fetchWithHeaderDeadline(
      "https://example.invalid/v1/messages",
      { method: "POST" },
      60_000,
      mid.signal,
      factory,
      ((_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      })) as unknown as typeof fetch,
    );
    mid.abort(new Error("client cancelled"));
    const midRes = await pending;
    expect(midRes.kind).toBe("error");
    expect(cleared).toEqual([5_000, 60_000]);
  });

  test("enterImageDecode release is idempotent and aborted waiters do not leak slots", async () => {
    const leases: Array<() => void> = [];
    for (let i = 0; i < IMAGE_NORMALIZE_CONCURRENCY; i++) {
      leases.push(await enterImageDecode());
    }
    const abort = new AbortController();
    const waiting = enterImageDecode(abort.signal);
    abort.abort(new Error("cancelled while queued"));
    await expect(waiting).rejects.toThrow("cancelled while queued");

    leases[0]!();
    leases[0]!();

    const reacquired = await enterImageDecode();
    const extraWait = enterImageDecode();
    let extraAcquired = false;
    void extraWait.then(release => { extraAcquired = true; release(); });
    await Promise.resolve();
    expect(extraAcquired).toBe(false);

    reacquired();
    for (let i = 1; i < leases.length; i++) leases[i]!();
    await extraWait;
  });

  test("sniffImageDimensions rejects corrupt zero-dimension headers", () => {
    const zeroPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
      0, 0, 0, 0, 0, 0, 0, 100,
    ]).toString("base64");
    const zeroGif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 10, 0]).toString("base64");
    expect(sniffImageDimensions(zeroPng)).toBeNull();
    expect(sniffImageDimensions(zeroGif)).toBeNull();
  });
});
