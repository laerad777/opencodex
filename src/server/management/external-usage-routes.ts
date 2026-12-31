import { isCivilDate, type ExternalDirectWindow } from "../../usage/external-direct";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";

const QUERY_KEYS = new Set(["since", "until", "granularity"]);

function parseQuery(params: URLSearchParams): ExternalDirectWindow | null {
  const keys = [...params.keys()];
  if (keys.some(key => !QUERY_KEYS.has(key)) || new Set(keys).size !== keys.length) return null;
  const since = params.get("since");
  const until = params.get("until");
  if (!isCivilDate(since) || !isCivilDate(until) || since > until) return null;
  return (params.get("granularity") ?? "day") === "day" ? { since, until } : null;
}

export async function handleExternalUsageRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config } = ctx;
  if (url.pathname !== "/api/usage/external-direct" || req.method !== "GET") return null;
  const { readExternalDirectUsage } = await import("../../usage/external-direct-client");
  const window = parseQuery(url.searchParams);
  const response = window
    ? jsonResponse(await readExternalDirectUsage(window, {
      baseUrl: process.env.OPENCODEX_EXTERNAL_USAGE_URL, signal: req.signal,
    }), 200, req, config)
    : jsonResponse({ error: "since and until must be ordered YYYY-MM-DD dates with granularity=day" }, 400, req, config);
  response.headers.set("cache-control", "no-store");
  return response;
}
