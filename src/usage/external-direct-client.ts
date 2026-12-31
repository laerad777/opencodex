import { readBoundedResponseBytes } from "../lib/bounded-body";
import { assessUrlDestination, resolvePublicAddresses } from "../lib/destination-policy";
import { pinnedHttpGet } from "../lib/pinned-http";
import {
  ExternalUsagePayloadError, normalizeExternalDirectUsage,
  type ExternalDirectUnavailableReason, type ExternalDirectUsage, type ExternalDirectWindow,
} from "./external-direct";

const EXTERNAL_USAGE_TIMEOUT_MS = 2_000;
const EXTERNAL_USAGE_MAX_BYTES = 8 * 1024 * 1024;
const PLAIN_HTTP_HOSTS: Record<string, true> = {
  "127.0.0.1": true, localhost: true, "[::1]": true,
};

/** The configured aggregator base, or null when it is not an address this proxy may contact. */
function parseExternalUsageBaseUrl(raw: string): URL | null {
  if (/[\s\\#?]/.test(raw)) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password || !url.hostname) return null;
  if (url.protocol === "http:") return PLAIN_HTTP_HOSTS[url.hostname] ? url : null;
  if (url.protocol !== "https:") return null;
  const assessment = assessUrlDestination(url.href);
  if (!assessment) return null;
  if (assessment.kind === "loopback" || assessment.kind === "localhost") return url;
  return assessment.kind === "public" || assessment.kind === "hostname" ? url : null;
}

function summaryUrl(base: URL, window: ExternalDirectWindow): URL {
  const target = new URL(base);
  target.pathname = `${base.pathname.replace(/\/+$/, "")}/api/v1/summary`;
  target.search = new URLSearchParams({
    ...window, granularity: "day", exclude_source: "ocx",
  }).toString();
  return target;
}

function failureReason(error: unknown, timeout: AbortSignal): ExternalDirectUnavailableReason {
  if (timeout.aborted) return "timeout";
  if (error instanceof ExternalUsagePayloadError || error instanceof SyntaxError) return "invalid_payload";
  if (error instanceof Error && "code" in error && error.code === "UnexpectedRedirect") return "redirect";
  // Destination / DNS policy failures happen before any outbound request body is read.
  if (error instanceof Error && (
    error.name === "DestinationDnsResolutionError"
    || /targets |resolves to |could not be resolved|must use HTTPS|is not a valid URL|has no hostname/i.test(error.message)
  )) return "invalid_config";
  return "unreachable";
}

async function fetchExternalSummary(target: URL, signal: AbortSignal): Promise<Response> {
  const assessment = assessUrlDestination(target.href);
  if (target.protocol === "http:"
    || assessment?.kind === "loopback"
    || assessment?.kind === "localhost") {
    return fetch(target, {
      redirect: "error", signal, headers: { accept: "application/json" },
    });
  }
  const resolved = await resolvePublicAddresses(target.href, { context: "external usage URL" });
  const pinned = resolved.addresses.find(address => address.family === 4) ?? resolved.addresses[0]!;
  const response = await pinnedHttpGet(target.href, pinned, signal, {
    headers: { accept: "application/json" },
    maxBytes: EXTERNAL_USAGE_MAX_BYTES,
    connectTimeoutMs: EXTERNAL_USAGE_TIMEOUT_MS,
    firstByteTimeoutMs: EXTERNAL_USAGE_TIMEOUT_MS,
    inactivityTimeoutMs: EXTERNAL_USAGE_TIMEOUT_MS,
    context: "external usage",
  });
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => undefined);
    throw Object.assign(new Error("redirect"), { code: "UnexpectedRedirect" });
  }
  return response;
}

/** Read-only and fail-open: every failure becomes `unavailable`, so the native report never depends on it. */
export async function readExternalDirectUsage(
  window: ExternalDirectWindow,
  options: { baseUrl: string | undefined; signal?: AbortSignal; timeoutMs?: number },
): Promise<ExternalDirectUsage> {
  const raw = options.baseUrl?.trim();
  if (!raw) return { status: "disabled" };
  const base = parseExternalUsageBaseUrl(raw);
  if (!base) return { status: "unavailable", reason: "invalid_config" };
  const timeout = AbortSignal.timeout(options.timeoutMs ?? EXTERNAL_USAGE_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const response = await fetchExternalSummary(summaryUrl(base, window), signal);
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return { status: "unavailable", reason: "http_status" };
    }
    const { bytes, oversized } = await readBoundedResponseBytes(response, { maxBytes: EXTERNAL_USAGE_MAX_BYTES, signal });
    if (oversized) return { status: "unavailable", reason: "too_large" };
    return normalizeExternalDirectUsage(JSON.parse(new TextDecoder().decode(bytes)), window);
  } catch (error) {
    return { status: "unavailable", reason: failureReason(error, timeout) };
  }
}
