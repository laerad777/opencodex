import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isUsageReport } from "../../gui/src/components/v2-usage/usage-validation";
import { saveConfig } from "../../src/config";
import * as destinationPolicy from "../../src/lib/destination-policy";
import { PinnedHttpError } from "../../src/lib/pinned-http";
import * as pinnedHttp from "../../src/lib/pinned-http";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { normalizeExternalDirectUsage, type ExternalDirectReport } from "../../src/usage/external-direct";
import { readExternalDirectUsage } from "../../src/usage/external-direct-client";
import { expectedDirect, externalUsageSummary, OCX_POISON_TOKENS } from "../helpers/external-usage-fixture";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { managementFetch } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const window = { since: "2026-12-29", until: "2026-12-31" };
const dates = ["2026-12-30", "2026-12-31"];
const summary = () => externalUsageSummary(dates, window);
const servers: { stop: (force?: boolean) => unknown }[] = [];

function upstream(handler: (request: Request) => Response | Promise<Response>): string {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  servers.push(server);
  return server.url.origin;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
});

function patched(change: (body: any) => void): unknown {
  const body = summary();
  change(body);
  return body;
}

describe("external direct usage", () => {
  test("contacts only loopback HTTP or validated HTTPS destinations", async () => {
    const contacted: string[] = [];
    const pinned: string[] = [];
    const network = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      contacted.push(String(input).split("?")[0]!);
      throw new Error("offline");
    }) as unknown as typeof fetch);
    const resolve = spyOn(destinationPolicy, "resolvePublicAddresses").mockResolvedValue({
      hostname: "usage.example.ts.net",
      addresses: [{ address: "93.184.216.34", family: 4 }],
      privateNetwork: false,
    });
    const pin = spyOn(pinnedHttp, "pinnedHttpGet").mockImplementation((async (url: string) => {
      pinned.push(url.split("?")[0]!);
      throw new Error("offline");
    }) as typeof pinnedHttp.pinnedHttpGet);
    try {
      for (const baseUrl of ["http://127.0.0.1:10180", "http://localhost", "http://[::1]:10180/", "https://127.0.0.1:8444/"]) {
        expect(await readExternalDirectUsage(window, { baseUrl })).toEqual({ status: "unavailable", reason: "unreachable" });
      }
      expect(await readExternalDirectUsage(window, { baseUrl: "https://usage.example.ts.net:8444/base/" }))
        .toEqual({ status: "unavailable", reason: "unreachable" });
      expect(contacted).toEqual([
        "http://127.0.0.1:10180/api/v1/summary", "http://localhost/api/v1/summary",
        "http://[::1]:10180/api/v1/summary", "https://127.0.0.1:8444/api/v1/summary",
      ]);
      expect(pinned).toEqual(["https://usage.example.ts.net:8444/base/api/v1/summary"]);
      expect(resolve).toHaveBeenCalled();
      for (const baseUrl of [
        "http://example.com", "http://10.0.0.5:10180", "http://169.254.169.254", "http://0.0.0.0:10180", "http://127.0.0.1.evil.test",
        "http://localhost.evil.test", "http://[::ffff:10.0.0.5]", "https://user:pass@example.com", "http://127.0.0.1@evil.test",
        "https://example.com/#x", "https://example.com/?x=1", "https://10.0.0.5/", "https://169.254.169.254/",
        "https://100.64.1.1/", "https://192.168.0.8/", "https://0.0.0.0/", "https://[fe80::1]/", "https://[fc00::1]/",
        "https://[::]", "file:///etc/passwd", "ftp://127.0.0.1", "127.0.0.1:10180", "http:\\\\127.0.0.1", "nonsense",
      ]) expect([baseUrl, await readExternalDirectUsage(window, { baseUrl })]).toEqual([baseUrl, { status: "unavailable", reason: "invalid_config" }]);
      expect(contacted).toHaveLength(4);
      expect(pinned).toHaveLength(1);

      for (const host of ["toString", "constructor", "valueOf", "__proto__"]) {
        expect(await readExternalDirectUsage(window, { baseUrl: `http://${host}:10180` }))
          .toEqual({ status: "unavailable", reason: "invalid_config" });
      }
      expect(contacted).toHaveLength(4);
      expect(pinned).toHaveLength(1);

      resolve.mockRejectedValue(new Error("external usage URL hostname evil.example resolves to a private-network address (10.0.0.5)"));
      expect(await readExternalDirectUsage(window, { baseUrl: "https://evil.example/" }))
        .toEqual({ status: "unavailable", reason: "invalid_config" });
      expect(pinned).toHaveLength(1);
    } finally {
      network.mockRestore();
      resolve.mockRestore();
      pin.mockRestore();
    }
  });

  test("DNS resolution honors the shared deadline", async () => {
    const resolve = spyOn(destinationPolicy, "resolvePublicAddresses").mockImplementation(
      () => new Promise(() => {}),
    );
    const pin = spyOn(pinnedHttp, "pinnedHttpGet").mockImplementation((async () => {
      throw new Error("should not dial");
    }) as typeof pinnedHttp.pinnedHttpGet);
    try {
      const started = Date.now();
      await expect(readExternalDirectUsage(window, {
        baseUrl: "https://usage.example.ts.net/",
        timeoutMs: 80,
      })).resolves.toEqual({ status: "unavailable", reason: "timeout" });
      expect(Date.now() - started).toBeLessThan(230);
      expect(pin).not.toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
      pin.mockRestore();
    }
  });

  test("pinned HTTPS bodies over 8 MiB are too_large", async () => {
    const pin = spyOn(pinnedHttp, "pinnedHttpGet").mockRejectedValue(
      new PinnedHttpError("output_byte_limit", "external usage exceeds 8388608 byte cap"),
    );
    const resolve = spyOn(destinationPolicy, "resolvePublicAddresses").mockResolvedValue({
      hostname: "usage.example.ts.net",
      addresses: [{ address: "93.184.216.34", family: 4 }],
      privateNetwork: false,
    });
    try {
      expect(await readExternalDirectUsage(window, { baseUrl: "https://usage.example.ts.net/" }))
        .toEqual({ status: "unavailable", reason: "too_large" });
      expect(pin).toHaveBeenCalled();
    } finally {
      pin.mockRestore();
      resolve.mockRestore();
    }
  });

  test("OCX rows contribute nothing however large they are, and every breakdown adds up", () => {
    const report = normalizeExternalDirectUsage(summary(), window);
    const expected = expectedDirect(dates.length);
    expect(report.totals).toMatchObject(expected);
    const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } = report.totals;
    expect(inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens).toBe(expected.totalTokens);
    for (const rows of [report.sources, report.nodes, report.models, report.days]) {
      expect(rows.reduce((total, row) => total + row.totalTokens, 0)).toBe(expected.totalTokens);
    }
    expect(report.reconciled).toEqual({ days: true, nodes: true, models: true });
    expect(report.sources.map(row => row.source)).toEqual(["agy-direct", "codex-direct", "omp-google-direct"]);
    expect(report.nodes.map(row => row.node).sort()).toEqual(["home1", "macbook", "macmini", "oracle"]);
    expect(report.lastSyncedAt).toBe("2026-12-31T01:02:03.123Z");
    expect(report.dedupSummary).toEqual({ skippedOcxOmpRecords: 503_367, skippedOcxCodexFiles: 41, doubleCountGuard: "active" });
  });

  test("disguised OCX rows stay out, new direct sources come in, and unknown ones are named", () => {
    const huge = { requests: 1, total_tokens: 777_777_777 };
    const report = normalizeExternalDirectUsage(patched(body => {
      body.by_source.push({ source: " OCX ", ...huge }, { source: "ocx-direct", ...huge }, { source: "mystery", ...huge },
        { source: "claude-direct", node: "oracle-ocx", ...huge }, { source: "future-cli-direct", requests: 1, total_tokens: 5 });
      body.by_node.push({ node: "relay", sources: ["ocx"], ...huge }, { node: "mixed", sources: { ocx: huge, "agy-direct": { requests: 0, total_tokens: 0 } } });
    }), window);
    expect(report.totals.totalTokens).toBe(expectedDirect(dates.length).totalTokens + 5);
    expect(report.ignoredSources).toEqual(["mystery"]);
    expect(report.nodes.find(row => row.node === "relay")).toBeUndefined();
    expect(report.nodes.find(row => row.node === "mixed")?.totalTokens).toBe(0);
    expect(report.reconciled).toEqual({ days: false, nodes: false, models: false });
  });

  test("renamed-host unattributed OCX poison is omitted from Direct machines", () => {
    const poison = {
      requests: 1, input_tokens: OCX_POISON_TOKENS, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0,
      thinking_tokens: 0, total_tokens: OCX_POISON_TOKENS, ocx_cost_usd: 12.5, direct_ref_cost_usd: 0,
    };
    const withSource = normalizeExternalDirectUsage(patched(body => {
      body.by_node.push({ node: "renamed-host", source: "ocx", status: "active", last_seen_at: "2026-12-31T01:02:03Z", ...poison });
    }), window);
    expect(withSource.nodes.find(row => row.node === "renamed-host")).toBeUndefined();
    expect(withSource.totals.totalTokens).toBe(expectedDirect(dates.length).totalTokens);

    const unattributed = normalizeExternalDirectUsage(patched(body => {
      body.by_node = [
        { node: "renamed-host", status: "active", last_seen_at: "2026-12-31T01:02:03Z", ...poison },
        { node: "home1", status: "active", last_seen_at: "2026-12-31T01:02:03Z", requests: 1, input_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 1, ocx_cost_usd: 0, direct_ref_cost_usd: 0 },
      ];
    }), window);
    expect(unattributed.nodes).toEqual([]);
    expect(unattributed.reconciled.nodes).toBe(false);
    expect(unattributed.totals.totalTokens).toBe(expectedDirect(dates.length).totalTokens);
  });

  test("payload-wide OCX evidence omits matching unattributed machines", () => {
    const directOnly = {
      requests: 1, input_tokens: 15, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0,
      thinking_tokens: 0, total_tokens: 15, ocx_cost_usd: 0, direct_ref_cost_usd: 0,
    };
    const machine = { node: "matching-host", status: "active", last_seen_at: "2026-12-31T01:02:03Z", ...directOnly };
    const directSources = () => ([
      { source: "agy-direct", ...directOnly },
    ]);
    const base = () => ({
      totals: { ...directOnly, ocx_cost_usd: 0 },
      series: [{ period: "2026-12-30", ...directOnly, sources: { "agy-direct": { ...directOnly } } }],
      by_source: directSources(),
      by_node: [machine],
      by_provider: [],
      by_model: [{ source: "agy-direct", provider: "google", model: "gemini", cost_basis: "reference", ...directOnly }],
      meta: { generated_at: "2026-12-31T01:05:00Z", ...window, granularity: "day" },
    });

    const costOnly = normalizeExternalDirectUsage((() => {
      const body = base();
      body.totals.ocx_cost_usd = 0.01;
      return body;
    })(), window);
    expect(costOnly.nodes).toEqual([]);
    expect(costOnly.reconciled.nodes).toBe(false);
    expect(costOnly.totals.totalTokens).toBe(15);

    const ocxMachine = normalizeExternalDirectUsage((() => {
      const body = base();
      body.by_node.push({
        node: "oracle-ocx", status: "active", last_seen_at: "2026-12-31T01:02:03Z",
        requests: 1, input_tokens: OCX_POISON_TOKENS, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0,
        thinking_tokens: 0, total_tokens: OCX_POISON_TOKENS, ocx_cost_usd: 12.5, direct_ref_cost_usd: 0,
      });
      return body;
    })(), window);
    expect(ocxMachine.nodes).toEqual([]);
    expect(ocxMachine.reconciled.nodes).toBe(false);
    expect(ocxMachine.totals.totalTokens).toBe(15);

    const nodeSourceOnly = normalizeExternalDirectUsage((() => {
      const body = base();
      body.by_node = [
        machine,
        {
          node: "relay", source: "mystery", status: "active", last_seen_at: "2026-12-31T01:02:03Z",
          requests: 1, input_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0,
          thinking_tokens: 0, total_tokens: 1, ocx_cost_usd: 0, direct_ref_cost_usd: 0,
        },
      ];
      return body;
    })(), window);
    expect(nodeSourceOnly.nodes).toEqual([]);
    expect(nodeSourceOnly.reconciled.nodes).toBe(false);
    expect(nodeSourceOnly.totals.totalTokens).toBe(15);
  });
  test("nested sources/providers ocx_cost_usd marks payload-wide non-direct evidence", () => {
    const directOnly = {
      requests: 1, input_tokens: 15, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0,
      thinking_tokens: 0, total_tokens: 15, ocx_cost_usd: 0, direct_ref_cost_usd: 0,
    };
    const machine = { node: "matching-host", status: "active", last_seen_at: "2026-12-31T01:02:03Z", ...directOnly };
    const base = () => ({
      totals: { ...directOnly, ocx_cost_usd: 0 },
      series: [{ period: "2026-12-30", ...directOnly, sources: { "fixture-direct": { ...directOnly } } }],
      by_source: [{ source: "fixture-direct", ...directOnly }],
      by_node: [machine],
      by_provider: [],
      by_model: [{ source: "fixture-direct", provider: "google", model: "gemini", cost_basis: "reference", ...directOnly }],
      meta: { generated_at: "2026-12-31T01:05:00Z", ...window, granularity: "day" },
    });

    const nestedSourceCost = normalizeExternalDirectUsage((() => {
      const body = base();
      body.series[0].sources["fixture-direct"].ocx_cost_usd = 0.25;
      return body;
    })(), window);
    expect(nestedSourceCost.nodes).toEqual([]);
    expect(nestedSourceCost.reconciled.nodes).toBe(false);
    expect(nestedSourceCost.totals.totalTokens).toBe(15);

    const nestedProviderCost = normalizeExternalDirectUsage((() => {
      const body = base();
      body.series[0].providers = { "google-antigravity": { ...directOnly, ocx_cost_usd: 0.25 } };
      return body;
    })(), window);
    expect(nestedProviderCost.nodes).toEqual([]);
    expect(nestedProviderCost.reconciled.nodes).toBe(false);
    expect(nestedProviderCost.totals.totalTokens).toBe(15);

    const nodeNestedCost = normalizeExternalDirectUsage((() => {
      const body = base();
      body.by_node = [
        {
          node: "home-nested", status: "active", last_seen_at: "2026-12-31T01:02:03Z", ...directOnly,
          sources: { "agy-direct": { ...directOnly, ocx_cost_usd: 0.25 } },
        },
        machine,
      ];
      return body;
    })(), window);
    expect(nodeNestedCost.nodes).toEqual([]);
    expect(nodeNestedCost.reconciled.nodes).toBe(false);

    const deepArrayCost = normalizeExternalDirectUsage((() => {
      const body = base();
      body.series[0].providers = [
        {
          name: "google-antigravity",
          sources: [{ nested: { deeper: { ocx_cost_usd: 0.25 } } }],
        },
      ];
      return body;
    })(), window);
    expect(deepArrayCost.nodes).toEqual([]);
    expect(deepArrayCost.reconciled.nodes).toBe(false);

    const zeroNestedCost = normalizeExternalDirectUsage((() => {
      const body = base();
      body.series[0].sources["fixture-direct"].ocx_cost_usd = 0;
      return body;
    })(), window);
    expect(zeroNestedCost.reconciled.nodes).toBe(true);
    expect(zeroNestedCost.nodes.map(row => row.node)).toEqual(["matching-host"]);
    expect(zeroNestedCost.totals.totalTokens).toBe(15);

    const zeroCostProviderMap = normalizeExternalDirectUsage((() => {
      const body = base();
      body.series[0].providers = {
        "google-antigravity": { ...body.series[0].sources["fixture-direct"], ocx_cost_usd: 0 },
      };
      return body;
    })(), window);
    expect(zeroCostProviderMap.reconciled.nodes).toBe(true);
    expect(zeroCostProviderMap.nodes).toHaveLength(1);
    expect(zeroCostProviderMap.nodes.map(row => row.node)).toEqual(["matching-host"]);
    expect(zeroCostProviderMap.ignoredSources).not.toContain("google-antigravity");
    expect(zeroCostProviderMap.totals.totalTokens).toBe(15);

    const positiveCostProviderMap = normalizeExternalDirectUsage((() => {
      const body = base();
      body.series[0].providers = {
        "google-antigravity": { ...body.series[0].sources["fixture-direct"], ocx_cost_usd: 0 },
      };
      body.series[0].providers["google-antigravity"].ocx_cost_usd = 0.25;
      return body;
    })(), window);
    expect(positiveCostProviderMap.nodes).toEqual([]);
    expect(positiveCostProviderMap.reconciled.nodes).toBe(false);
    expect(positiveCostProviderMap.ignoredSources).not.toContain("google-antigravity");
    expect(positiveCostProviderMap.totals.totalTokens).toBe(15);

    const zeroCostOcxSourceArray = normalizeExternalDirectUsage((() => {
      const body = base();
      body.by_model[0].sources = [{ source: "ocx", ocx_cost_usd: 0 }];
      return body;
    })(), window);
    expect(zeroCostOcxSourceArray.nodes).toEqual([]);
    expect(zeroCostOcxSourceArray.reconciled.nodes).toBe(false);
    expect(zeroCostOcxSourceArray.totals.totalTokens).toBe(15);

    const zeroCostOcxUnderProviders = normalizeExternalDirectUsage((() => {
      const body = base();
      body.series[0].providers = [{ sources: [{ source: "ocx", ocx_cost_usd: 0 }] }];
      return body;
    })(), window);
    expect(zeroCostOcxUnderProviders.nodes).toEqual([]);
    expect(zeroCostOcxUnderProviders.reconciled.nodes).toBe(false);
    expect(zeroCostOcxUnderProviders.totals.totalTokens).toBe(15);
  });

  test("component and cost mismatches flip reconciliation flags", () => {
    const costOnly = normalizeExternalDirectUsage(patched(body => {
      body.by_node.find((entry: { node: string }) => entry.node === "macmini").direct_ref_cost_usd = 21;
      body.by_model.find((entry: { source: string }) => entry.source === "agy-direct").direct_ref_cost_usd = 22;
      body.series[0].sources["agy-direct"].direct_ref_cost_usd = 23;
    }), window);
    expect(costOnly.reconciled).toEqual({ days: false, nodes: false, models: false });

    const shifted = normalizeExternalDirectUsage(patched(body => {
      const row = body.by_node.find((entry: { node: string }) => entry.node === "macmini");
      row.input_tokens -= 1;
      row.output_tokens += 1;
      row.total_tokens = row.input_tokens + row.cache_read_tokens + row.cache_write_tokens + row.output_tokens;
    }), window);
    expect(shifted.reconciled.nodes).toBe(false);
    expect(shifted.reconciled.days).toBe(true);
    expect(shifted.reconciled.models).toBe(true);
  });

  test("money and count overflows reject the payload", () => {
    expect(() => normalizeExternalDirectUsage(patched(body => {
      body.by_source[1].direct_ref_cost_usd = Number.MAX_VALUE;
      body.by_source[2].direct_ref_cost_usd = Number.MAX_VALUE;
    }), window)).toThrow(/^invalid external usage/);
    expect(() => normalizeExternalDirectUsage(patched(body => {
      body.by_source[1].input_tokens = Number.MAX_SAFE_INTEGER;
      body.by_source[2].input_tokens = 1;
    }), window)).toThrow(/^invalid external usage/);
  });

  test("a missing source table falls back to model rows, and bare totals are never trusted", () => {
    const expected = expectedDirect(dates.length).totalTokens;
    expect(normalizeExternalDirectUsage(patched(body => { delete body.by_source; }), window).totals.totalTokens).toBe(expected);
    expect(normalizeExternalDirectUsage(patched(body => { delete body.by_source; delete body.by_model; }), window).totals.totalTokens).toBe(expected);
    expect(() => normalizeExternalDirectUsage({ totals: summary().totals }, window)).toThrow();
  });

  test("a stated total that counts thinking twice is recomputed from its parts", () => {
    const report = normalizeExternalDirectUsage(patched(body => {
      for (const row of body.by_source) row.total_tokens += row.thinking_tokens;
    }), window);
    expect(report.totals.totalTokens).toBe(expectedDirect(dates.length).totalTokens);
  });

  test("malformed numbers, shapes and windows are rejected", () => {
    const bad: [string, (body: any) => void][] = [
      ["negative", body => { body.by_source[1].output_tokens = -1; }],
      ["infinite", body => { body.by_source[1].output_tokens = Infinity; }],
      ["NaN", body => { body.by_model[1].requests = NaN; }],
      ["fraction", body => { body.by_source[1].requests = 1.5; }],
      ["text", body => { body.by_source[1].input_tokens = "12"; }],
      ["negative cost", body => { body.by_source[1].direct_ref_cost_usd = -0.01; }],
      ["infinite cost", body => { body.by_source[1].direct_ref_cost_usd = Infinity; }],
      ["overflow", body => { body.by_source[1].input_tokens = Number.MAX_SAFE_INTEGER; }],
      ["source type", body => { body.by_source[1].source = 7; }],
      ["table type", body => { body.by_source = {}; }],
      ["bad day", body => { body.series[0].period = "2026-02-30"; }],
      ["day outside the window", body => { body.series[0].period = "2026-12-01"; }],
      ["wider window", body => { body.meta.since = "2026-12-01"; }],
      ["hourly", body => { body.meta.granularity = "hour"; }],
    ];
    for (const [label, change] of bad) {
      expect(() => { normalizeExternalDirectUsage(patched(change), window); throw new Error(`accepted ${label}`); }).toThrow(/^invalid external usage/);
    }
    for (const payload of [null, [], "text", 3]) expect(() => normalizeExternalDirectUsage(payload, window)).toThrow();
  });

  test("every upstream failure degrades to a reason without following redirects", async () => {
    let followed = 0;
    const target = upstream(() => { followed += 1; return Response.json(summary()); });
    const read = (baseUrl: string | undefined, timeoutMs?: number) => readExternalDirectUsage(window, { baseUrl, timeoutMs });
    expect(await read(undefined)).toEqual({ status: "disabled" });
    expect(await read("  ")).toEqual({ status: "disabled" });
    expect(await read("http://10.0.0.5")).toEqual({ status: "unavailable", reason: "invalid_config" });
    expect(await read(upstream(() => Response.redirect(`${target}/api/v1/summary`, 302)))).toEqual({ status: "unavailable", reason: "redirect" });
    expect(followed).toBe(0);
    expect(await read(upstream(() => new Response("no", { status: 503 })))).toEqual({ status: "unavailable", reason: "http_status" });
    for (const text of ["<html>", '{"by_source":[{"source":"agy-direct","requests":NaN}]}', '{"by_source":[{"source":"agy-direct","requests":1e999}]}']) {
      expect(await read(upstream(() => new Response(text)))).toEqual({ status: "unavailable", reason: "invalid_payload" });
    }
    expect(await read(upstream(() => new Response("x".repeat(8 * 1024 * 1024 + 1))))).toEqual({ status: "unavailable", reason: "too_large" });
    expect(await read(upstream(() => new Promise<Response>(() => {})), 50)).toEqual({ status: "unavailable", reason: "timeout" });
    const stalled = upstream(() => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("{")); } })));
    expect(await read(stalled, 50)).toEqual({ status: "unavailable", reason: "timeout" });
    const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const closedUrl = closed.url.origin;
    await closed.stop(true);
    expect(await read(closedUrl)).toEqual({ status: "unavailable", reason: "unreachable" });
  });
});

describe("GET /api/usage/external-direct", () => {
  let home = "";
  let codexHome: IsolatedCodexHome;
  const saved = { home: process.env.OPENCODEX_HOME, url: process.env.OPENCODEX_EXTERNAL_USAGE_URL };

  beforeEach(() => {
    codexHome = installIsolatedCodexHome("ocx-external-usage-codex-");
    home = mkdtempSync(join(tmpdir(), "ocx-external-usage-"));
    process.env.OPENCODEX_HOME = home;
    delete process.env.OPENCODEX_EXTERNAL_USAGE_URL;
    saveConfig({ port: 0, hostname: "127.0.0.1", defaultProvider: "openai",
      providers: { openai: { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", authMode: "forward" } } } as OcxConfig);
    writeFileSync(join(home, "usage.jsonl"), `${JSON.stringify({
      requestId: "own", timestamp: Date.now() - 1_000, provider: "openai", model: "gpt-5.5", status: 200, durationMs: 10,
      usageStatus: "reported", usage: { inputTokens: 10, outputTokens: 5 }, totalTokens: 15,
    })}\n`, { mode: 0o600 });
  });

  afterEach(() => {
    for (const [key, value] of [["OPENCODEX_HOME", saved.home], ["OPENCODEX_EXTERNAL_USAGE_URL", saved.url]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    codexHome.restore();
    removeTreeWithRetry(home);
  });

  test("shares the usage auth gate and leaves the native report and ledger untouched", async () => {
    const seen: string[] = [];
    const url = upstream(request => {
      const target = new URL(request.url);
      seen.push(`${request.method} ${target.pathname}${target.search}`);
      expect(request.headers.get("authorization")).toBeNull();
      expect(request.headers.get("x-opencodex-api-key")).toBeNull();
      return Response.json(summary());
    });
    const server = startServer(0);
    const route = new URL("/api/usage/external-direct?since=2026-12-29&until=2026-12-31&granularity=day", server.url);
    const native = async () => {
      const body = await (await managementFetch(new URL("/api/usage?client=all&device=all&range=30d&surface=all", server.url))).json();
      expect(isUsageReport(body)).toBe(true);
      return { ...body, generatedAt: 0 };
    };
    try {
      expect(await (await managementFetch(route)).json()).toEqual({ status: "disabled" });
      const before = await native();
      const ledger = readFileSync(join(home, "usage.jsonl"));
      const files = readdirSync(home).sort();

      process.env.OPENCODEX_EXTERNAL_USAGE_URL = url;
      const rejected = await fetch(route, { headers: { "x-opencodex-api-key": "wrong" } });
      expect([rejected.status, (await fetch(new URL("/api/usage", server.url), { headers: { "x-opencodex-api-key": "wrong" } })).status]).toEqual([401, 401]);
      expect(seen).toEqual([]);

      const response = await managementFetch(route);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const report = await response.json() as ExternalDirectReport;
      expect(report.totals).toMatchObject(expectedDirect(dates.length));
      expect(seen).toEqual(["GET /api/v1/summary?since=2026-12-29&until=2026-12-31&granularity=day&exclude_source=ocx"]);

      expect(await native()).toEqual(before);
      expect(before.summary.totalTokens).toBe(15);
      expect(readFileSync(join(home, "usage.jsonl"))).toEqual(ledger);
      expect(readdirSync(home).sort()).toEqual(files);

      for (const query of ["", "?since=2026-12-31&until=2026-12-01", "?since=2026-02-30&until=2026-12-01",
        "?since=2026-12-01&until=2026-12-02&granularity=hour", "?since=2026-12-01&until=2026-12-02&url=http://evil.test"]) {
        expect((await managementFetch(new URL(`/api/usage/external-direct${query}`, server.url))).status).toBe(400);
      }
      expect(seen).toHaveLength(1);
    } finally {
      await server.stop(true);
    }
  });
});
