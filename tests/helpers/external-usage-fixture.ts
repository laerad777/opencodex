/** Aggregator summary with OCX rows far larger than the direct ones, so any leak shows in a total. */
export const OCX_POISON_TOKENS = 999_999_999;

type Tokens = { requests: number; input: number; read: number; write: number; output: number; thinking: number; usd: number };

function totals({ requests, input, read, write, output, thinking, usd }: Tokens) {
  return {
    requests, input_tokens: input, cache_read_tokens: read, cache_write_tokens: write, output_tokens: output,
    thinking_tokens: thinking, total_tokens: input + read + write + output, ocx_cost_usd: 0, direct_ref_cost_usd: usd,
  };
}

const POISON = {
  requests: OCX_POISON_TOKENS, input_tokens: OCX_POISON_TOKENS, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0,
  thinking_tokens: OCX_POISON_TOKENS, total_tokens: OCX_POISON_TOKENS, ocx_cost_usd: 303_489.05, direct_ref_cost_usd: OCX_POISON_TOKENS,
};

const DIRECT = [
  { source: "agy-direct", node: "macmini", provider: "google-antigravity", model: "gemini-3-pro", cost_basis: "subscription-included",
    day: { requests: 11, input: 1_000_001, read: 5_000_002, write: 300_003, output: 40_004, thinking: 2_262, usd: 1.25 } },
  { source: "codex-direct", node: "home1", provider: "openai", model: "gpt-5.5", cost_basis: "reference",
    day: { requests: 7, input: 200_005, read: 900_006, write: 0, output: 30_007, thinking: 0, usd: 2.5 } },
  { source: "omp-google-direct", node: "macbook", provider: "google", model: "gemini-3-flash", cost_basis: "reference",
    day: { requests: 3, input: 50_008, read: 0, write: 9, output: 6_010, thinking: 5, usd: 0.125 } },
  { source: "omp-google-direct", node: "oracle", provider: "google", model: "gemini-3-flash", cost_basis: "reference",
    day: { requests: 2, input: 11, read: 12, write: 13, output: 14, thinking: 1, usd: 0.0625 } },
];

const FIELDS = ["requests", "input", "read", "write", "output", "thinking", "usd"] as const;

function sum(items: Tokens[]): Tokens {
  const total: Tokens = { requests: 0, input: 0, read: 0, write: 0, output: 0, thinking: 0, usd: 0 };
  for (const item of items) for (const field of FIELDS) total[field] += item[field];
  return total;
}

/** What a correct reader must report for `days` identical days of the direct rows above. */
export function expectedDirect(days: number) {
  const day = sum(DIRECT.map(row => row.day));
  return {
    requests: day.requests * days,
    totalTokens: (day.input + day.read + day.write + day.output) * days,
    thinkingTokens: day.thinking * days,
    directRefCostUsd: day.usd * days,
  };
}

export function externalUsageSummary(dates: readonly string[], window: { since: string; until: string }) {
  const over = (rows: typeof DIRECT) => totals(sum(dates.flatMap(() => rows.map(row => row.day))));
  const group = (key: "source" | "node" | "provider") => [...new Set(DIRECT.map(row => row[key]))]
    .map(value => ({ [key]: value, ...over(DIRECT.filter(row => row[key] === value)) }));
  return {
    totals: { ...POISON, cache_hit_rate: 0.8662, total_cost_usd: 306_347.34 },
    series: dates.map(period => ({
      period, ...POISON,
      sources: {
        ocx: { ...POISON },
        ...Object.fromEntries([...new Set(DIRECT.map(row => row.source))].map(source => [
          source, totals(sum(DIRECT.filter(row => row.source === source).map(row => row.day))),
        ])),
      },
      providers: { openai: { ...POISON } },
    })),
    by_source: [{ source: "ocx", ...POISON }, ...group("source")],
    by_node: [
      { node: "oracle-ocx", status: "active", last_seen_at: "2099-01-01T00:00:00Z", skipped_ocx_omp_records: 0, ...POISON },
      ...DIRECT.map(row => ({
        node: row.node, source: row.source, status: "active", last_seen_at: "2026-12-31T01:02:03.123456+00:00",
        skipped_ocx_omp_records: 23_058, ...over([row]),
      })),
    ],
    by_provider: [{ provider: "openai", ...POISON }],
    by_model: [
      { source: "ocx", provider: "openai", model: "gpt-5.5", cost_basis: "list", ...POISON },
      ...DIRECT.map(row => ({ source: row.source, provider: row.provider, model: row.model, cost_basis: row.cost_basis, ...over([row]) })),
    ],
    filters: { sources: ["ocx", "agy-direct"], nodes: ["oracle-ocx"], providers: ["openai"] },
    meta: {
      generated_at: "2026-12-31T01:05:00Z", ...window, granularity: "day", ocx_sync: { status: "ok" },
      dedup_summary: { total_skipped_ocx_omp_records: 503_367, total_skipped_ocx_codex_files: 41, double_count_guard: "active" },
    },
  };
}
