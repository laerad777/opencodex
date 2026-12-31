import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createOpenAIChatAdapter as createOpenAIChatAdapterProduction } from "../../../src/adapters/openai-chat";
import { createResponsesPassthroughAdapter as createResponsesPassthroughAdapterProduction } from "../../../src/adapters/openai-responses";
import {
  InvalidOpenAiVirtualModelRegistryError,
  applyOpenAiVirtualModel,
  resolveOpenAiVirtualModel,
  validateOpenAiVirtualModelDefinition,
} from "../../../src/providers/openai-virtual-models";
import {
  OPENAI_API_PROVIDER_ID,
  OPENAI_CODEX_PROVIDER_ID,
  projectOpenAiTierMigration,
} from "../../../src/providers/openai-tiers";
import { handleChatCompletions } from "../../../src/server/chat-completions";
import {
  collectBufferedResponsesSse,
  inspectBufferedResponsesTerminal,
} from "../../../src/server/responses/buffered-sse-json";
import { formatPassthroughUpstreamError } from "../../../src/server/responses/passthrough-error";
import { describeUpstreamConnectFailure } from "../../../src/server/responses/upstream-error";
import { OPENAI_PROVIDER_TIER_VERSION, type AdapterEvent, type OcxConfig, type OcxParsedRequest, type OcxProviderConfig } from "../../../src/types";
import { acquireOwnedSpendHome } from "../../helpers/owned-spend-home";
import { createTestTranslatorBudget, withTestTranslatorBudget } from "../../helpers/translator-budget";

const releaseSpendHome = acquireOwnedSpendHome();
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  releaseSpendHome();
});

const chatProvider: OcxProviderConfig = {
  adapter: "openai-chat",
  baseUrl: "https://example.test/v1",
  apiKey: "fixture-key",
  authMode: "key",
};

const responsesProvider: OcxProviderConfig = {
  adapter: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "fixture-key",
  authMode: "key",
};

const createOpenAIChatAdapter = (...args: Parameters<typeof createOpenAIChatAdapterProduction>) =>
  withTestTranslatorBudget(createOpenAIChatAdapterProduction(...args));

const createResponsesPassthroughAdapter = (...args: Parameters<typeof createResponsesPassthroughAdapterProduction>) =>
  withTestTranslatorBudget(createResponsesPassthroughAdapterProduction(...args));

async function collectNonHeartbeat(stream: AsyncGenerator<AdapterEvent>): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  for await (const event of stream) {
    if (event.type !== "heartbeat") events.push(event);
  }
  return events;
}

function sse(frames: unknown[], done = true): string {
  const lines = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`);
  if (done) lines.push("data: [DONE]\n\n");
  return lines.join("");
}

function responsesSse(type: string, payload: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
}

function chunkedStream(bytes: Uint8Array, chunkSize: number): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const next = Math.min(bytes.byteLength, offset + chunkSize);
      controller.enqueue(bytes.subarray(offset, next));
      offset = next;
    },
  });
}

describe("openai-chat token accounting and stream_options.include_usage", () => {
  test("streaming buildRequest sets stream_options.include_usage and final usage-only chunk captures all counters", async () => {
    const adapter = createOpenAIChatAdapter(chatProvider);
    const req = adapter.buildRequest({
      modelId: "gpt-4o",
      stream: true,
      context: { messages: [{ role: "user", content: "ping", timestamp: 0 }] },
      options: {},
    });
    expect(JSON.parse(req.body).stream_options).toEqual({ include_usage: true });

    const body = sse([
      { choices: [{ delta: { content: "hello" }, finish_reason: null }], usage: null },
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: null },
      {
        choices: [],
        usage: {
          prompt_tokens: 120,
          completion_tokens: 45,
          total_tokens: 165,
          prompt_tokens_details: { cached_tokens: 80 },
          completion_tokens_details: { reasoning_tokens: 15 },
        },
      },
    ]);
    const events = await collectNonHeartbeat(adapter.parseStream(new Response(body)));
    expect(events).toEqual([
      { type: "text_delta", text: "hello" },
      {
        type: "done",
        usage: {
          inputTokens: 120,
          outputTokens: 45,
          cachedInputTokens: 80,
          reasoningOutputTokens: 15,
        },
      },
    ]);
  });

  test("empty or non-object trailing usage chunks do not clobber captured stream usage", async () => {
    const adapter = createOpenAIChatAdapter(chatProvider);
    for (const badUsage of [{}, [], "none", true]) {
      const body = sse([
        { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] },
        {
          choices: [],
          usage: {
            prompt_tokens: 50,
            completion_tokens: 12,
            prompt_tokens_details: { cached_tokens: 20 },
            completion_tokens_details: { reasoning_tokens: 4 },
          },
        },
        { choices: [], usage: badUsage },
      ]);
      const events = await collectNonHeartbeat(adapter.parseStream(new Response(body)));
      expect(events.at(-1)).toEqual({
        type: "done",
        usage: {
          inputTokens: 50,
          outputTokens: 12,
          cachedInputTokens: 20,
          reasoningOutputTokens: 4,
        },
      });
    }
  });

  test("buffered parseResponse supports Responses-style usage aliases and ignores empty or non-object usage", async () => {
    const adapter = createOpenAIChatAdapter(chatProvider);
    const aliased = await adapter.parseResponse!(new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: {
        input_tokens: 90,
        output_tokens: 30,
        input_tokens_details: { cached_tokens: 40 },
        output_tokens_details: { reasoning_tokens: 10 },
      },
    })));
    expect(aliased.at(-1)).toEqual({
      type: "done",
      usage: {
        inputTokens: 90,
        outputTokens: 30,
        cachedInputTokens: 40,
        reasoningOutputTokens: 10,
      },
    });

    for (const badUsage of [{}, [], "n/a", true]) {
      const events = await adapter.parseResponse!(new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: badUsage,
      })));
      expect(events.at(-1)).toEqual({ type: "done", usage: undefined });
    }
  });

  test("captured stream usage survives malformed SSE frame and premature EOF errors", async () => {
    const adapter = createOpenAIChatAdapter(chatProvider);
    const usageFrame = {
      choices: [],
      usage: {
        prompt_tokens: 33,
        completion_tokens: 7,
        prompt_tokens_details: { cached_tokens: 11 },
      },
    };
    const expectedUsage = { inputTokens: 33, outputTokens: 7, cachedInputTokens: 11 };

    const malformed = await collectNonHeartbeat(adapter.parseStream(new Response(
      `data: ${JSON.stringify(usageFrame)}\n\ndata: {broken-json\n\ndata: [DONE]\n\n`,
    )));
    expect(malformed.at(-1)).toEqual({
      type: "error",
      message: "malformed upstream SSE data frame",
      usage: expectedUsage,
    });

    const truncatedTool = await collectNonHeartbeat(adapter.parseStream(new Response(sse([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "bash", arguments: '{"cmd":' } }] } }] },
      usageFrame,
    ], false))));
    expect(truncatedTool.at(-1)).toMatchObject({
      type: "error",
      usage: expectedUsage,
    });

    const truncatedEmpty = await collectNonHeartbeat(adapter.parseStream(new Response(sse([usageFrame], false))));
    expect(truncatedEmpty.at(-1)).toMatchObject({
      type: "error",
      usage: expectedUsage,
    });
  });
});

describe("openai-chat streaming parser edge cases", () => {
  test("whitespace-only initial tool name does not shadow a subsequent real function name", async () => {
    const adapter = createOpenAIChatAdapter(chatProvider);
    const body = sse([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_ws", function: { name: "   ", arguments: '{"a":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "lookup", arguments: "1}" } }] } }] },
      { choices: [{ delta: { tool_calls: [] }, finish_reason: "tool_calls" }] },
    ]);
    const events = await collectNonHeartbeat(adapter.parseStream(new Response(body)));
    expect(events).toEqual([
      { type: "tool_call_start", id: "call_ws", name: "lookup" },
      { type: "tool_call_delta", arguments: '{"a":1}' },
      { type: "tool_call_end" },
      { type: "done", usage: undefined },
    ]);
  });

  test("fragmented tool arguments stay within tight live_transient budget without double reservation", async () => {
    const payloadArgs = JSON.stringify({ text: "a".repeat(240) });
    const wire = new TextEncoder().encode(sse([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_frag", function: { name: "emit", arguments: payloadArgs.slice(0, 120) } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: null, function: { name: null, arguments: payloadArgs.slice(120) } }] } }] },
      { choices: [{ delta: { tool_calls: null }, finish_reason: "tool_calls" }] },
    ]));
    const firstLineBytes = new TextEncoder().encode(
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_frag", function: { name: "emit", arguments: payloadArgs.slice(0, 120) } }] } }] })}\n`,
    ).byteLength;
    const budget = createTestTranslatorBudget({
      maxLiveTransientBytes: Math.ceil(firstLineBytes * 1.6),
    });
    const events = await collectNonHeartbeat(
      createOpenAIChatAdapterProduction(chatProvider).parseStream(new Response(chunkedStream(wire, 19)), budget),
    );
    expect(events.some(event => event.type === "error")).toBe(false);
    expect(events).toContainEqual({ type: "tool_call_start", id: "call_frag", name: "emit" });
    expect(events).toContainEqual({ type: "tool_call_delta", arguments: payloadArgs });
    expect(events.at(-1)).toEqual({ type: "done", usage: undefined });
    expect(budget.snapshot()).toMatchObject({ currentBytes: 0, activeCalls: 0, overflows: 0 });
  });

  test("truncated trailing UTF-8 sequence at EOF flushes through TextDecoder and fails closed on invalid JSON", async () => {
    const prefix = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok');
    const broken = new Uint8Array(prefix.byteLength + 2);
    broken.set(prefix, 0);
    broken.set([0xe2, 0x82], prefix.byteLength);
    const budget = createTestTranslatorBudget();
    const events = await collectNonHeartbeat(
      createOpenAIChatAdapterProduction(chatProvider).parseStream(new Response(chunkedStream(broken, 5)), budget),
    );
    expect(events).toEqual([{ type: "error", message: "malformed upstream SSE data frame" }]);
    expect(budget.snapshot()).toMatchObject({ currentBytes: 0, activeCalls: 0 });
  });

  test("openaiChatEofTolerance recovers complete JSON tool calls at premature EOF and still rejects incomplete JSON", async () => {
    const tolerant = createOpenAIChatAdapter({ ...chatProvider, openaiChatEofTolerance: true });
    const completeBody = sse([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_ok", function: { name: "bash", arguments: '{"cmd":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"pwd"}' } }] } }] },
    ], false);
    const completeEvents = await collectNonHeartbeat(tolerant.parseStream(new Response(completeBody)));
    expect(completeEvents).toEqual([
      { type: "tool_call_start", id: "call_ok", name: "bash" },
      { type: "tool_call_delta", arguments: '{"cmd":"pwd"}' },
      { type: "tool_call_end" },
      { type: "done", usage: undefined },
    ]);

    const incompleteBody = sse([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_cut", function: { name: "bash", arguments: '{"cmd":"pw' } }] } }] },
    ], false);
    const incompleteEvents = await collectNonHeartbeat(tolerant.parseStream(new Response(incompleteBody)));
    expect(incompleteEvents.at(-1)?.type).toBe("error");
    expect(incompleteEvents.some(event => event.type === "done")).toBe(false);
  });
});

describe("openai-responses terminal events and buffered SSE collection", () => {
  test("passthrough parseStream handles response.completed usage, response.incomplete, and response.failed", async () => {
    const adapter = createResponsesPassthroughAdapter(responsesProvider);

    const completedStream = [
      responsesSse("response.output_text.delta", { delta: "hel" }),
      responsesSse("response.output_text.delta", { delta: "lo" }),
      responsesSse("response.completed", {
        response: {
          id: "resp_1",
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "hello" }] }],
          usage: {
            input_tokens: 40,
            output_tokens: 15,
            total_tokens: 55,
            input_tokens_details: { cached_tokens: 12 },
            output_tokens_details: { reasoning_tokens: 6 },
          },
        },
      }),
    ].join("");
    const completedEvents = await collectNonHeartbeat(adapter.parseStream(new Response(completedStream)));
    expect(completedEvents).toEqual([
      { type: "text_delta", text: "hello" },
      {
        type: "done",
        usage: {
          inputTokens: 40,
          outputTokens: 15,
          totalTokens: 55,
          cachedInputTokens: 12,
          reasoningOutputTokens: 6,
        },
      },
    ]);

    const incompleteStream = responsesSse("response.incomplete", {
      response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
    });
    expect(await collectNonHeartbeat(adapter.parseStream(new Response(incompleteStream)))).toEqual([
      { type: "incomplete", reason: "max_output_tokens" },
    ]);

    const failedStream = responsesSse("response.failed", {
      response: { status: "failed", error: { message: "upstream rate limit exceeded" } },
    });
    expect(await collectNonHeartbeat(adapter.parseStream(new Response(failedStream)))).toEqual([
      { type: "error", message: "upstream rate limit exceeded" },
    ]);
  });

  test("collectBufferedResponsesSse distinguishes missing terminal EOF, bare error, and completed/failed terminals", async () => {
    const missing = await collectBufferedResponsesSse(
      new Response(responsesSse("response.created", { response: { id: "resp_cut", status: "in_progress", output: [] } })).body!,
      new AbortController(),
    );
    expect(missing).toMatchObject({ ok: false, kind: "missing_terminal" });

    const bareOverload = await collectBufferedResponsesSse(
      new Response(responsesSse("error", {
        error: { type: "server_error", code: "server_is_overloaded", message: "upstream overloaded" },
      })).body!,
      new AbortController(),
    );
    expect(bareOverload).toMatchObject({
      ok: false,
      kind: "missing_terminal",
      upstreamError: "upstream overloaded",
      upstreamErrorType: "server_error",
      upstreamErrorCode: "server_is_overloaded",
    });

    const embeddedError = inspectBufferedResponsesTerminal(responsesSse("response.completed", {
      response: { status: "completed", output: [], error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "slow down" } },
    }));
    expect(embeddedError).toMatchObject({
      ok: true,
      terminal: {
        status: "failed",
        failedCompletion: { error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "slow down" } },
      },
    });
  });
});

describe("429/503/timeout/upstream error mapping and passthrough fidelity", () => {
  test("handleChatCompletions preserves structured 429/503 metadata when upstream error.message is non-string and handles JSON null", async () => {
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "fixture",
      providers: {
        fixture: {
          adapter: "openai-responses",
          baseUrl: "https://provider.example.test/v1",
          authMode: "key",
          apiKey: "fixture-key",
          transientRetryOn5xx: { attempts: 1 },
        },
      },
    };
    const makeReq = () => new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture/model", messages: [{ role: "user", content: "hi" }], stream: false }),
    });

    globalThis.fetch = (async () => new Response(
      JSON.stringify({ error: { message: { nested: "detail" }, type: "rate_limit_error", code: "rate_limit_exceeded" } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "17" } },
    )) as typeof fetch;
    const rateLimited = await handleChatCompletions(makeReq(), config, { model: "", provider: "" });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get("retry-after")).toBe("17");
    expect(await rateLimited.json()).toMatchObject({
      error: { type: "rate_limit_error", code: "rate_limit_exceeded" },
    });

    globalThis.fetch = (async () => new Response("null", {
      status: 503,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
    const nullBody = await handleChatCompletions(makeReq(), config, { model: "", provider: "" });
    expect(nullBody.status).toBe(503);
    expect(await nullBody.json()).toMatchObject({
      error: { type: "server_error", code: "server_is_overloaded" },
    });
  });

  test("handleChatCompletions defensive failed JSON handles last_error, undeclared_tool_call, and explicit replay veto", async () => {
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "fixture",
      providers: {
        fixture: {
          adapter: "openai-responses",
          baseUrl: "https://provider.example.test/v1",
          authMode: "key",
          apiKey: "fixture-key",
          transientRetryOn5xx: { attempts: 1 },
        },
      },
    };
    const makeReq = () => new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture/model", messages: [{ role: "user", content: "hi" }], stream: false }),
    });

    globalThis.fetch = (async () => Response.json({
      id: "resp_failed_json",
      status: "failed",
      retryable: false,
      last_error: { type: "upstream_error", code: "undeclared_tool_call", message: 404 },
    })) as typeof fetch;
    const response = await handleChatCompletions(makeReq(), config, { model: "", provider: "" });
    expect(response.status).toBe(502);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(await response.json()).toMatchObject({
      error: { code: "undeclared_tool_call" },
    });
  });

  test("formatPassthroughUpstreamError normalizes HTTP-date Retry-After and honors x-should-retry: false on 503", async () => {
    const now = Date.UTC(2026, 6, 26, 12, 0, 0);
    const futureDate = new Date(now + 45_000).toUTCString();
    const rateLimited = formatPassthroughUpstreamError(429, JSON.stringify({ error: { message: "slow down" } }), {
      headers: new Headers({ "content-type": "application/json", "retry-after": futureDate }),
      now,
    });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get("retry-after")).toBe("45");

    const vetoed503 = formatPassthroughUpstreamError(503, "", {
      headers: new Headers({ "retry-after": "10", "x-should-retry": "false" }),
      now,
    });
    expect(vetoed503.status).toBe(503);
    expect(vetoed503.headers.get("retry-after")).toBeNull();
    expect(vetoed503.headers.get("x-should-retry")).toBe("false");
  });

  test("describeUpstreamConnectFailure redacts @-containing credentials and reports DOMException TimeoutError", () => {
    const secret = ["p@ss", "secret", "99"].join("-");
    const url = `https://alice@corp.example:${secret}@api.example.com/v1/responses`;
    const tlsErr = Object.assign(new Error(`ERR_TLS_CERT_ALTNAME_INVALID fetching "${url}"`), {
      code: "ERR_TLS_CERT_ALTNAME_INVALID",
    });
    const tlsMsg = describeUpstreamConnectFailure(tlsErr, 5000);
    expect(tlsMsg).not.toContain(secret);
    expect(tlsMsg).not.toContain("corp.example");
    expect(tlsMsg).toContain("https://<redacted>@api.example.com/v1/responses");
    expect(tlsMsg).toContain("does not match api.example.com");

    const timeoutMsg = describeUpstreamConnectFailure(new DOMException("Timeout elapsed", "TimeoutError"), 4321);
    expect(timeoutMsg).toBe("Provider connect timeout after 4321ms");
  });
});

describe("openai-tiers and openai-virtual-models boundaries", () => {
  test("projectOpenAiTierMigration rewrites dangling v2 defaultProvider chatgpt to canonical openai", () => {
    const input = {
      port: 10100,
      defaultProvider: "chatgpt",
      openaiProviderTierVersion: OPENAI_PROVIDER_TIER_VERSION,
      providers: {},
    } as unknown as OcxConfig;
    const result = projectOpenAiTierMigration(input);
    expect(result.changed).toBe(true);
    expect(result.config.defaultProvider).toBe(OPENAI_CODEX_PROVIDER_ID);
    expect(result.config.providers[OPENAI_CODEX_PROVIDER_ID]?.adapter).toBe("openai-responses");
    expect(projectOpenAiTierMigration(result.config).changed).toBe(false);
  });

  test("validateOpenAiVirtualModelDefinition rejects malformed shapes and applyOpenAiVirtualModel is idempotent", () => {
    for (const bad of [
      null,
      [],
      { wireModelId: "", reasoningMode: "pro" },
      { wireModelId: " gpt-5.4", reasoningMode: "pro" },
      { wireModelId: "openai/gpt-5.4", reasoningMode: "pro" },
      { wireModelId: "same-id", reasoningMode: "pro" },
      { wireModelId: "gpt-5.4", reasoningMode: "standard" },
    ]) {
      expect(() => validateOpenAiVirtualModelDefinition("same-id", bad)).toThrow(InvalidOpenAiVirtualModelRegistryError);
    }
    expect(validateOpenAiVirtualModelDefinition("gpt-5.4-pro", { wireModelId: "gpt-5.4", reasoningMode: "pro" })).toEqual({
      selectedModelId: "gpt-5.4-pro",
      wireModelId: "gpt-5.4",
      reasoningMode: "pro",
    });
    expect(resolveOpenAiVirtualModel("other-provider", "gpt-5.4-pro")).toBeUndefined();

    const parsed = {
      modelId: "gpt-5.6-sol-pro",
      stream: false,
      context: { messages: [] },
      options: {},
      _rawBody: { model: "gpt-5.6-sol-pro", reasoning: { effort: "high" } },
    } as unknown as OcxParsedRequest;
    const route = {
      providerName: OPENAI_API_PROVIDER_ID,
      modelId: "gpt-5.6-sol-pro",
      provider: responsesProvider,
    } as Parameters<typeof applyOpenAiVirtualModel>[1];
    const logCtx: { model: string; provider: string; resolvedModel?: string; wireModel?: string } = { model: "", provider: OPENAI_API_PROVIDER_ID };
    const first = applyOpenAiVirtualModel(parsed, route, logCtx);
    const second = applyOpenAiVirtualModel(parsed, route, logCtx);
    expect(first).toEqual({ selectedModelId: "gpt-5.6-sol-pro", wireModelId: "gpt-5.6-sol", reasoningMode: "pro" });
    expect(second).toEqual(first);
    expect(route.modelId).toBe("gpt-5.6-sol");
    expect(parsed.modelId).toBe("gpt-5.6-sol");
    expect(logCtx).toMatchObject({ model: "gpt-5.6-sol-pro", resolvedModel: "gpt-5.6-sol", wireModel: "gpt-5.6-sol" });
    expect(parsed._rawBody).toEqual({ model: "gpt-5.6-sol", reasoning: { effort: "high", mode: "pro" } });
  });
});
