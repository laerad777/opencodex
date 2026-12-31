# Direct Usage

Usage recorded outside the proxy, and how the Usage page adds it to the proxy's own report.

## Source and trust

`OPENCODEX_EXTERNAL_USAGE_URL` names one operator-run aggregator. It is unset by default, and the
route then answers `{ status: "disabled" }` without any network request.
`src/usage/external-direct-client.ts` accepts `https:` addresses and plain HTTP on `127.0.0.1`,
`localhost` or `[::1]` only. It refuses credentials, queries and fragments, follows no redirect, sends
no proxy credential, stops after two seconds and reads at most 8 MiB.

`GET /api/usage/external-direct` (`src/server/management/external-usage-routes.ts`) passes the same
management gate as `GET /api/usage` and loads its reader on demand. It is absent from the Remote Link and hub relay
read lists. An aggregator failure is a 200 with `status: "unavailable"` and a reason code; neither the
address nor the upstream body is returned or logged. Nothing here reads or writes the usage ledger, its
indexes or the summary cache.

## Counting rules

`src/usage/external-direct.ts` rebuilds every number from attributed rows:

- The aggregator's own totals include OCX traffic and are never read. A payload with no per-source rows
  is rejected.
- A row counts only when its source name ends in `-direct` and has no `ocx` segment, and its node is not
  `oracle-ocx`. Other source names are listed in `ignoredSources`.
- Totals come from `by_source`, then `by_model`, then `series`. `reconciled` states whether the day,
  node and model breakdowns add up to them, and the page warns when one does not.
- A row's total is input, cache read, cache write and output. Thinking tokens are a subset of output. A
  stated total is used only when one of the four is missing.
- A negative, fractional, non-finite or unsafe count rejects the whole payload.

## Presentation

`gui/src/components/v2-usage/use-direct-usage.ts` offers the All, OCX and Direct scopes once the server
reports a configured aggregator. OCX is the default and renders the native report unchanged. All and
Direct request the native report without app, device or classifier filters, because direct rows carry
none of them. All is the native summary plus direct totals; the API list-price cost and the direct
reference cost are never added together.

Aggregator days are UTC and proxy days are local. `directUsageWindow` in
`gui/src/components/v2-usage/usage-direct.ts` requests the same date labels the report shows, so days
line up by label and the totals match the chart. The page states the UTC window. The open-ended range
starts at 2020-01-01.
