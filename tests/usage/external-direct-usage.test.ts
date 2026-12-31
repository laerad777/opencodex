import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isUsageReport } from "../../gui/src/components/v2-usage/usage-validation";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { normalizeExternalDirectUsage, type ExternalDirectReport } from "../../src/usage/external-direct";
import { readExternalDirectUsage } from "../../src/usage/external-direct-client";
import { expectedDirect, externalUsageSummary } from "../helpers/external-usage-fixture";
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
  test("contacts only loopback HTTP or credential-free HTTPS addresses", async () => {
    const contacted: string[] = [];
    const network = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      contacted.push(String(input).split("?")[0]!);
      throw new Error("offline");
    }) as unknown as typeof fetch);
    try {
      for (const baseUrl of ["http://127.0.0.1:10180", "http://localhost", "http://[::1]:10180/", "https://usage.example.ts.net:8444/base/"]) {
        expect(await readExternalDirectUsage(window, { baseUrl })).toEqual({ status: "unavailable", reason: "unreachable" });
      }
      const allowed = ["http://127.0.0.1:10180/api/v1/summary", "http://localhost/api/v1/summary",
        "http://[::1]:10180/api/v1/summary", "https://usage.example.ts.net:8444/base/api/v1/summary"];
      expect(contacted).toEqual(allowed);
      for (const baseUrl of [
        "http://example.com", "http://10.0.0.5:10180", "http://169.254.169.254", "http://0.0.0.0:10180", "http://127.0.0.1.evil.test",
        "http://localhost.evil.test", "http://[::ffff:10.0.0.5]", "https://user:pass@example.com", "http://127.0.0.1@evil.test",
        "https://example.com/#x", "https://example.com/?x=1", "file:///etc/passwd", "ftp://127.0.0.1", "127.0.0.1:10180", "http:\\\\127.0.0.1", "nonsense",
      ]) expect([baseUrl, await readExternalDirectUsage(window, { baseUrl })]).toEqual([baseUrl, { status: "unavailable", reason: "invalid_config" }]);
      expect(contacted).toEqual(allowed);
    } finally {
      network.mockRestore();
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
      expect(seen).toEqual(["GET /api/v1/summary?since=2026-12-29&until=2026-12-31&granularity=day"]);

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
