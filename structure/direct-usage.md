# Direct Usage

Usage recorded outside the proxy, and how the Usage page adds it to the proxy's own report.

## Source and trust

`OPENCODEX_EXTERNAL_USAGE_URL` names one operator-run aggregator. It is unset by default, and the
route then answers `{ status: "disabled" }` without any network request.
`src/usage/external-direct-client.ts` accepts plain HTTP on `127.0.0.1`, `localhost`, `::1` or
`[::1]` only (Set membership on the lowercased hostname), and `https:` loopback or public
destinations validated through `assessUrlDestination` + `resolvePublicAddresses` with a DNS-pinned
connect (`pinnedHttpGet`). DNS resolution and the pinned GET share one deadline; an oversized pinned
body is `too_large`. Private, link-local, CGNAT, metadata, unspecified and multicast targets are
rejected before any outbound request. It refuses credentials, queries and fragments, follows no
redirect, sends no auth/cookie headers, stops after two seconds and reads at most 8 MiB. Requests
pass `exclude_source=ocx`.

`GET /api/usage/external-direct` (`src/server/management/external-usage-routes.ts`) passes the same
management gate as `GET /api/usage` and loads its reader on demand. It is absent from the Remote Link and hub relay
read lists. An aggregator failure is a 200 with `status: "unavailable"` and a reason code; neither the
address nor the upstream body is returned or logged. Nothing here reads or writes the usage ledger, its
indexes or the summary cache.

## Counting rules

`src/usage/external-direct.ts` rebuilds every number from attributed rows:

- Aggregator `totals` are never used to compute Direct totals (`totals.ocx_cost_usd` is inspected
  strictly as negative attribution evidence). A payload with no per-source rows is rejected.
- A row counts only when its source name ends in `-direct` and has no `ocx` segment, and its node is not
  `oracle-ocx`. Other source names are listed in `ignoredSources`.
- Totals come from `by_source`, then `by_model`, then `series`. `reconciled` compares every displayed
  count field and `direct_ref_cost_usd` between those breakdowns and the source totals, and the page
  warns when one does not. Unattributed `by_node` rows are shown only when the payload has zero
  payload-wide OCX / non-direct evidence (across `totals`, `by_source`, `by_provider`, `by_model`,
  `series`, and every `by_node` row including dropped OCX-only machines — including positive
  `ocx_cost_usd` and explicit non-direct `source` markers nested under `sources` / `providers`,
  while `providers` map keys are never treated as source names) and the
  machine totals reconcile; otherwise `nodes` is empty and the page says so.
- A row's total is input, cache read, cache write and output. Thinking tokens are a subset of output. A
  stated total is used only when one of the four is missing.
- A negative, fractional, non-finite or unsafe count rejects the whole payload.

## Presentation

`gui/src/components/v2-usage/use-direct-usage.ts` tracks aggregator capability
(`unknown` / `enabled` / `disabled`) separately from the synthetic empty pre-2020 Direct report, so a
disabled install never gains scope controls from that empty shape. It offers All, OCX and Direct once
capability is `enabled`. OCX is the default and renders the native report unchanged. All and Direct
request the native report without app, device or classifier filters, because direct rows carry none of
them. All is the native summary plus direct totals with scaled-BigInt exact decimal addition
(`gui/src/components/v2-usage/exact-count.ts`); the API list-price cost and the direct reference cost
are never added together. Combined day rows keep `exactRequests` / `exactTotalTokens` as canonical
decimal strings so summary cards, bar/heatmap labels and tooltips never round through IEEE-754 —
`Number(...)` stays only for chart geometry.

Aggregator days are UTC and proxy days are local. `directUsageWindow` in
`gui/src/components/v2-usage/usage-direct.ts` requests the same date labels the report shows, so days
line up by label and the totals match the chart. The page states the UTC window. The open-ended range
starts at 2020-01-01.
