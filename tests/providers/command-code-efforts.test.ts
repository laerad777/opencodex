import { afterEach, expect, test } from "bun:test";
import { createCommandCodeAdapter } from "../../src/adapters/command-code";
import {
  commandCodeReasoningEfforts,
  PROFILE_PAGE_MAX_BYTES,
  refreshCommandCodeReasoningEfforts,
  resetCommandCodeReasoningEffortsForTest,
} from "../../src/providers/command-code-efforts";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import type { OcxParsedRequest } from "../../src/types";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

const measured: Array<[string, string[]]> = [
  ["deepseek/deepseek-v4.1-flash", ["low", "medium", "high", "xhigh", "max"]],
  ["deepseek/deepseek-v4-flash", ["low", "medium", "high", "xhigh", "max"]],
  ["deepseek/deepseek-v4-flash-vision-exp", ["low", "medium", "high", "xhigh", "max"]],
  ["z-ai/glm-5.3-flash", ["low", "medium", "high", "xhigh", "max"]],
  ["zai-org/GLM-5.3", ["low", "medium", "high", "xhigh", "max"]],
  ["Qwen/Qwen3.8-Flash", ["low", "medium", "high", "xhigh", "max"]],
  ["google/gemini-3.7-flash", ["low", "medium", "high", "xhigh", "max"]],
  ["moonshotai/Kimi-K3", ["low", "medium", "high", "xhigh", "max"]],
  ["MiniMaxAI/MiniMax-M3", ["low", "medium", "high", "xhigh", "max"]],
  ["xiaomi/mimo-v2.5", ["low", "medium", "high", "xhigh", "max"]],
  ["xai/grok-4.5", ["low", "medium", "high", "xhigh", "max"]],
  ["xai/grok-4.6", ["low", "medium", "high", "xhigh", "max"]],
  ["tencent/hy3-paid", ["low", "medium", "high", "xhigh", "max"]],
  ["tencent/hy4-preview", ["low", "medium", "high", "xhigh", "max"]],
  ["stepfun/Step-3.7-Flash", ["low", "medium", "high", "xhigh", "max"]],
  ["Qwen/Qwen3.8-Max", ["low", "medium", "high", "xhigh", "max"]],
  ["Qwen/Qwen3.8-27B", ["low", "medium", "high", "xhigh", "max"]],
  ["meta/muse-spark-1.2-contributor", ["low", "medium", "high", "xhigh", "max"]],
  ["meta/muse-spark-1.3-contributor", ["low", "medium", "high", "xhigh", "max"]],
  ["nvidia/nemotron-3-ultra-550b-a55b", ["low", "medium", "high", "xhigh", "max"]],
  ["meituan/LongCat-2.0:free", ["low", "medium", "high", "xhigh", "max"]],
  ["inclusionai/ling-3.0-flash-sante:free", ["low", "medium", "high", "xhigh", "max"]],
  ["thinkingmachines/inkling-small", ["low", "medium", "high", "xhigh", "max"]],
  ["moonshotai/Kimi-K2.7-Code", ["low", "medium", "high", "xhigh"]],
  ["moonshotai/Kimi-K2.7-Code-Highspeed", ["low", "high", "xhigh", "max"]],
  ["xiaomi/mimo-v2.5-pro", ["low", "medium", "high"]],
  ["Qwen/Qwen3.7-32B", ["low", "medium", "high", "xhigh"]],
  ["Qwen/Qwen3.7-72B", ["low", "medium", "high", "xhigh"]],
  ["Qwen/Qwen3.6-35B-A22B", ["low", "medium", "high", "xhigh"]],
  ["poolside/laguna-s-2.1-free", ["medium"]],
  ["google/gemini-3.8-flash", ["low", "medium", "high"]],
];

const adapter = createCommandCodeAdapter({ adapter: "command-code", baseUrl: "https://api.commandcode.ai", apiKey: "synthetic-command-key" });
function request(modelId: string, reasoning: string): OcxParsedRequest {
  return { modelId, stream: true, context: { systemPrompt: [], messages: [], tools: [] },
    options: { reasoning, maxOutputTokens: 100 } };
}
afterEach(() => resetCommandCodeReasoningEffortsForTest());

test.each(measured)("%s exposes and forwards every measured effort", async (modelId, ladder) => {
  expect(commandCodeReasoningEfforts(modelId)).toEqual(ladder);
  expect(commandCodeReasoningEfforts(modelId.toUpperCase())).toEqual(ladder);
  for (const id of ["command-code", "commandcode"]) {
    expect(PROVIDER_REGISTRY.find(entry => entry.id === id)?.modelReasoningEfforts?.[modelId]).toEqual(ladder);
  }
  for (const effort of ladder) {
    const built = await adapter.buildRequest(request(modelId, effort));
    expect(JSON.parse(built.body).params.reasoning_effort).toBe(effort);
  }
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    if (ladder.includes(effort)) continue;
    const built = await adapter.buildRequest(request(modelId, effort));
    expect(JSON.parse(built.body).params).not.toHaveProperty("reasoning_effort");
  }
});

test("a measured row without a profile remembers rejections without guessing a URL", async () => {
  const model = "moonshotai/Kimi-K3";
  let calls = 0;
  const fetch = async () => { calls++; return new Response("", { status: 404 }); };
  expect(await refreshCommandCodeReasoningEfforts(model, fetch, "max")).toEqual(["low", "medium", "high", "xhigh"]);
  expect(calls).toBe(0);
  expect(commandCodeReasoningEfforts(model)).toEqual(["low", "medium", "high", "xhigh"]);
  const built = await adapter.buildRequest(request(model, "max"));
  expect(JSON.parse(built.body).params).not.toHaveProperty("reasoning_effort");
});

test("the first rejected send for a measured row retries without its effort", async () => {
  const sends: Array<{ url: string; body: string }> = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    sends.push({ url, body: String(init?.body ?? "") });
    return sends.length === 1
      ? new Response(JSON.stringify({ error: "unsupported reasoning_effort" }), { status: 400 })
      : new Response("{}", { status: 200 });
  }) as typeof globalThis.fetch;
  const sendingAdapter = createCommandCodeAdapter({ adapter: "command-code", baseUrl: "https://api.commandcode.ai",
    apiKey: "synthetic-command-key", fetch } as Parameters<typeof createCommandCodeAdapter>[0] & { fetch: typeof globalThis.fetch });
  const built = await sendingAdapter.buildRequest(request("moonshotai/Kimi-K3", "max"));
  expect(JSON.parse(built.body).params.reasoning_effort).toBe("max");
  const response = await sendingAdapter.fetchResponse(built);
  expect(response.status).toBe(200);
  expect(sends).toHaveLength(2);
  expect(sends.every(send => send.url.endsWith("/v1/generate"))).toBe(true);
  expect(JSON.parse(sends[1]!.body).params).not.toHaveProperty("reasoning_effort");
  expect(commandCodeReasoningEfforts("moonshotai/Kimi-K3")).toEqual(["low", "medium", "high", "xhigh"]);
});

test("command-code stream handles empty rawFinishReason, nested error envelopes, usage edge cases, and malformed frames", async () => {
  const errResp = new Response([
    "event: message",
    ": keepalive",
    "null",
    "[1,2,3]",
    "{broken",
    "",
    JSON.stringify({ type: "tool-call", toolCallId: "", toolName: "", input: { a: 1 } }),
    JSON.stringify({
      type: "finish",
      rawFinishReason: "",
      finishReason: "error",
      totalUsage: {
        inputTokens: 12,
        outputTokens: Number.NaN,
        cachedInputTokens: 4,
        outputTokenDetails: { reasoningTokens: 7 },
      },
    }),
  ].join("\n"));

  const events = [];
  for await (const event of adapter.parseStream(errResp, createTestTranslatorBudget())) events.push(event);
  expect(events[0]).toMatchObject({ type: "tool_call_start", name: "tool" });
  expect((events[0] as { id: string }).id.length).toBeGreaterThan(0);
  expect(events[1]).toEqual({ type: "tool_call_delta", arguments: '{"a":1}' });
  expect(events[2]).toEqual({ type: "tool_call_end" });
  expect(events[3]).toEqual({
    type: "error",
    message: 'Command Code upstream ended the turn with finishReason "error"',
    status: 502,
    errorType: "upstream_error",
    usage: {
      inputTokens: 12,
      outputTokens: 0,
      totalTokens: 12,
      cachedInputTokens: 4,
      cacheReadInputTokens: 4,
      reasoningOutputTokens: 7,
    },
  });

  const topMessageErr = new Response([
    JSON.stringify({ type: "error", message: "top-level stream failure" }),
    JSON.stringify({ type: "error", error: { error: { message: "nested stream failure" } } }),
    JSON.stringify({ type: "finish", rawFinishReason: "", finishReason: "tool-calls", usage: { inputTokens: -5, outputTokens: Infinity } }),
  ].join("\n"));
  const events2 = [];
  for await (const event of adapter.parseStream(topMessageErr, createTestTranslatorBudget())) events2.push(event);
  expect(events2).toEqual([
    { type: "error", message: "top-level stream failure", status: 502 },
    { type: "error", message: "nested stream failure", status: 502 },
    { type: "done", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, stopReason: "tool-calls" },
  ]);
});

test("command-code fetchResponse re-throws caller abort during 400 effort inspection and profile refresh", async () => {
  const abortController = new AbortController();
  const reason = new Error("caller aborted effort check");
  const bodyAbortAdapter = createCommandCodeAdapter({
    adapter: "command-code",
    baseUrl: "https://api.commandcode.ai",
    apiKey: "synthetic-command-key",
    fetch: (async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":"unsupported'));
        abortController.abort(reason);
      },
    }), { status: 400 })) as typeof globalThis.fetch,
  } as Parameters<typeof createCommandCodeAdapter>[0] & { fetch: typeof globalThis.fetch });

  const built = await bodyAbortAdapter.buildRequest(request("deepseek/deepseek-v4-flash", "max"));
  await expect(bodyAbortAdapter.fetchResponse(built, { abortSignal: abortController.signal })).rejects.toBe(reason);

  const profileController = new AbortController();
  const profileReason = new Error("caller aborted profile fetch");
  const profileAbortAdapter = createCommandCodeAdapter({
    adapter: "command-code",
    baseUrl: "https://api.commandcode.ai",
    apiKey: "synthetic-command-key",
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("commandcode.ai/models/")) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
          profileController.abort(profileReason);
        });
      }
      return new Response(JSON.stringify({ error: "unsupported reasoning_effort" }), { status: 400 });
    }) as typeof globalThis.fetch,
  } as Parameters<typeof createCommandCodeAdapter>[0] & { fetch: typeof globalThis.fetch });

  const built2 = await profileAbortAdapter.buildRequest(request("deepseek/deepseek-v4-flash", "max"));
  await expect(profileAbortAdapter.fetchResponse(built2, { abortSignal: profileController.signal })).rejects.toBe(profileReason);
});

test("refreshCommandCodeReasoningEfforts rejects oversized truncated profile pages and oversized credit refusals fail open", async () => {
  const oversizedPage = "Reasoning efforts high are supported; no mapping." + "x".repeat(PROFILE_PAGE_MAX_BYTES + 1024);
  expect(await refreshCommandCodeReasoningEfforts("deepseek/deepseek-v4-flash", async () => new Response(oversizedPage)))
    .toBeUndefined();

  const creditAdapter = createCommandCodeAdapter({
    adapter: "command-code",
    baseUrl: "https://api.commandcode.ai",
    authMode: "oauth",
    apiKey: "synthetic-command-key",
    fetch: (async () => Response.json({
      success: false,
      error: { code: "BAD_REQUEST", message: "You have insufficient credits to make this request." + " ".repeat(9000) },
    }, { status: 400 })) as typeof globalThis.fetch,
  } as Parameters<typeof createCommandCodeAdapter>[0] & { fetch: typeof globalThis.fetch });
  const built = await creditAdapter.buildRequest(request("deepseek/deepseek-v4-flash", "high"));
  const res = await creditAdapter.fetchResponse(built);
  expect(res.status).toBe(400);
  expect(res.headers.get("x-opencodex-refusal")).toBeNull();
});
