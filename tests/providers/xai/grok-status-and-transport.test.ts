import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  grokDefaultReasoningEffort,
  grokReasoningEffortOption,
  isGrokReasoningEffort,
  sanitizeGrokReasoningEfforts,
} from "../../../src/grok/effort";
import { findManagedRegion } from "../../../src/grok/inject";
import { inspectGrokConfig } from "../../../src/grok/inspect";
import { grokConversationSessionId, withGrokSessionIdentity } from "../../../src/grok/session-identity";
import { grokFenceEndpointDrift, readGrokStatus } from "../../../src/grok/status";
import {
  isXaiGrokCliResponsesDestination,
  resolveProviderTransport,
  XAI_GROK_CLI_BASE_URL,
  XAI_GROK_CLIENT_VERSION,
} from "../../../src/providers/xai-transport";
import type { OcxProviderConfig } from "../../../src/types";
import { removeTreeWithRetry } from "../../helpers/remove-tree";

const BEGIN = "# >>> opencodex managed block — do not edit (removed by `ocx stop`) >>>";
const END = "# <<< opencodex managed block <<<";

describe("Grok CRLF inspection and status parsing", () => {
  test("findManagedRegion, inspectGrokConfig, and readGrokStatus recognize CRLF managed blocks", () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-grok-crlf-"));
    const grokHome = join(root, ".grok");
    mkdirSync(grokHome);
    const crlfConfig = [
      "[user]",
      'theme = "dark"',
      "",
      BEGIN,
      "[model_providers.opencodex]",
      'base_url = "http://127.0.0.1:10123/v1"',
      "",
      "[model.ocx-xai-grok-4-7]",
      'model = "xai/grok-4.7"',
      "context_window = 256000",
      "",
      "[model.ocx-escaped]",
      'model = "vendor/\\"quoted\\""',
      END,
      "",
    ].join("\r\n");
    writeFileSync(join(grokHome, "config.toml"), crlfConfig, "utf8");
    try {
      const region = findManagedRegion(crlfConfig);
      expect(region).not.toBeNull();
      expect(region?.orphaned).toBe(false);
      expect(crlfConfig.slice(region!.start, region!.end)).toStartWith(BEGIN);
      expect(crlfConfig.slice(region!.start, region!.end)).toEndWith(END);

      expect(inspectGrokConfig({ grokHome })).toEqual({ kind: "present" });
      const status = readGrokStatus({ grokHome });
      expect(status.present).toBe(true);
      expect(status.baseUrl).toBe("http://127.0.0.1:10123/v1");
      expect(status.models).toEqual([
        { alias: "ocx-xai-grok-4-7", id: "xai/grok-4.7", contextWindow: 256000 },
        { alias: "ocx-escaped", id: 'vendor/"quoted"' },
      ]);
    } finally {
      removeTreeWithRetry(root);
    }
  });

  test("CRLF orphaned begin marker reports orphaned_marker in inspect and absent in readGrokStatus", () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-grok-crlf-orphan-"));
    const grokHome = join(root, ".grok");
    mkdirSync(grokHome);
    writeFileSync(join(grokHome, "config.toml"), `${BEGIN}\r\n[model.ocx-a]\r\nmodel = "a"\r\n`, "utf8");
    try {
      expect(inspectGrokConfig({ grokHome })).toEqual({ kind: "orphaned_marker" });
      expect(readGrokStatus({ grokHome })).toMatchObject({ present: false, baseUrl: null, models: [] });
    } finally {
      removeTreeWithRetry(root);
    }
  });

  test("readGrokStatus supports legacy per-model base_url fallback and drift detection", () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-grok-legacy-status-"));
    const grokHome = join(root, ".grok");
    mkdirSync(grokHome);
    writeFileSync(join(grokHome, "config.toml"), [
      BEGIN,
      "[model.ocx-legacy]",
      'base_url = "http://127.0.0.1:10150/v1"',
      'model = "openai/gpt-5"',
      "context_window = -10",
      END,
      "",
    ].join("\r\n"), "utf8");
    try {
      const status = readGrokStatus({ grokHome });
      expect(status).toMatchObject({
        present: true,
        baseUrl: "http://127.0.0.1:10150/v1",
        models: [{ alias: "ocx-legacy", id: "openai/gpt-5" }],
      });
      expect(status.models[0]!.contextWindow).toBeUndefined();
      expect(grokFenceEndpointDrift(status, 10150)).toBeNull();
      expect(grokFenceEndpointDrift(status, 10100, 10150)).toBeNull();
      expect(grokFenceEndpointDrift(status, 10100, 10102)).toEqual({ fencePort: 10150, livePort: 10100 });
      expect(grokFenceEndpointDrift({ present: false, baseUrl: status.baseUrl }, 10100)).toBeNull();
      expect(grokFenceEndpointDrift({ present: true, baseUrl: "http://127.0.0.1/v1" }, 10100)).toBeNull();
      expect(grokFenceEndpointDrift({ present: true, baseUrl: "not-a-url" }, 10100)).toBeNull();
      expect(grokFenceEndpointDrift(status, 0)).toBeNull();
    } finally {
      removeTreeWithRetry(root);
    }
  });
});

describe("Grok effort and session identity helpers", () => {
  test("sanitizes invalid or duplicate reasoning efforts and selects default deterministically", () => {
    expect(isGrokReasoningEffort("xhigh")).toBe(true);
    expect(isGrokReasoningEffort("ultra")).toBe(false);
    expect(sanitizeGrokReasoningEfforts(undefined)).toEqual([]);
    expect(sanitizeGrokReasoningEfforts(["high", "ultra", "low", "high", "max"])).toEqual(["high", "low", "max"]);

    expect(grokDefaultReasoningEffort([])).toBeUndefined();
    expect(grokDefaultReasoningEffort(["low", "high"], "low")).toBe("low");
    expect(grokDefaultReasoningEffort(["low", "medium", "high"], "ultra")).toBe("medium");
    expect(grokDefaultReasoningEffort(["low", "high"])).toBe("high");
    expect(grokDefaultReasoningEffort(["low", "xhigh"])).toBe("low");

    expect(grokReasoningEffortOption("xhigh", true)).toEqual({
      id: "xhigh",
      value: "xhigh",
      label: "XHigh",
      description: "Extra high reasoning effort",
      default: true,
    });
  });

  test("promotes validated x-grok-conv-id to session_id only for Grok surface without existing session headers", () => {
    const valid = new Headers({ "x-opencodex-grok": "1", "x-grok-conv-id": "  turn-summary-abc_1:2.3  " });
    expect(grokConversationSessionId(valid)).toBe("turn-summary-abc_1:2.3");

    expect(grokConversationSessionId(new Headers({ "x-grok-conv-id": "abc" }))).toBeUndefined();
    expect(grokConversationSessionId(new Headers({ "x-opencodex-grok": "1", "x-grok-conv-id": "abc", session_id: "existing" }))).toBeUndefined();
    expect(grokConversationSessionId(new Headers({ "x-opencodex-grok": "1", "x-grok-conv-id": "abc", "thread-id": "t1" }))).toBeUndefined();
    expect(grokConversationSessionId(new Headers({ "x-opencodex-grok": "1", "x-grok-conv-id": "../bad" }))).toBeUndefined();
    expect(grokConversationSessionId(new Headers({ "x-opencodex-grok": "1", "x-grok-conv-id": "a".repeat(129) }))).toBeUndefined();

    const original = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "x-opencodex-grok": "1", "x-grok-conv-id": "conv-123" },
      body: "{}",
    });
    const promoted = withGrokSessionIdentity(original);
    expect(promoted).not.toBe(original);
    expect(promoted.headers.get("session_id")).toBe("conv-123");

    const untouched = new Request("http://localhost/v1/responses", { headers: { "x-grok-conv-id": "conv-123" } });
    expect(withGrokSessionIdentity(untouched)).toBe(untouched);
  });
});

describe("xAI transport Request-input preservation and CLI host check", () => {
  test("preserves headers from a Request input when init is omitted", async () => {
    let seenHeaders: Headers | undefined;
    const configured = {
      adapter: "openai-chat",
      baseUrl: "https://api.x.ai/v1",
      authMode: "oauth",
      apiKey: "oauth-token",
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seenHeaders = new Headers(init?.headers);
        return new Response("{}", { status: 200 });
      }) as typeof globalThis.fetch,
    } as OcxProviderConfig & { fetch: typeof globalThis.fetch };

    const effective = resolveProviderTransport("xai", configured, "session-key");
    const req = new Request(`${XAI_GROK_CLI_BASE_URL}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer request-token",
        "Content-Type": "application/json",
        "x-grok-req-id": "caller-request-id",
      },
      body: "{}",
    });
    await effective.fetch!(req);

    expect(seenHeaders?.get("authorization")).toBe("Bearer request-token");
    expect(seenHeaders?.get("content-type")).toBe("application/json");
    expect(seenHeaders?.get("x-grok-req-id")).toBe("caller-request-id");
    expect(seenHeaders?.get("user-agent")).toBe(`opencodex-grok/${XAI_GROK_CLIENT_VERSION}`);
    expect(seenHeaders?.get("x-grok-client-identifier")).toBe("opencodex");
  });

  test("isXaiGrokCliResponsesDestination accepts only HTTPS cli-chat-proxy.grok.com on port 443", () => {
    expect(isXaiGrokCliResponsesDestination({ baseUrl: XAI_GROK_CLI_BASE_URL })).toBe(true);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "https://CLI-CHAT-PROXY.GROK.COM:443/v1" })).toBe(true);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "https://api.x.ai/v1" })).toBe(false);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "http://cli-chat-proxy.grok.com/v1" })).toBe(false);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "https://cli-chat-proxy.grok.com:444/v1" })).toBe(false);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "invalid" })).toBe(false);
  });
});
