import { readBoundedResponseBytes } from "../lib/bounded-body";
import {
  ExternalUsagePayloadError, normalizeExternalDirectUsage,
  type ExternalDirectUnavailableReason, type ExternalDirectUsage, type ExternalDirectWindow,
} from "./external-direct";

const EXTERNAL_USAGE_TIMEOUT_MS = 2_000;
const EXTERNAL_USAGE_MAX_BYTES = 8 * 1024 * 1024;
const PLAIN_HTTP_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The configured aggregator base, or null when it is not an address this proxy may contact. */
function parseExternalUsageBaseUrl(raw: string): URL | null {
  if (/[\s\\#?]/.test(raw)) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password || !url.hostname) return null;
  if (url.protocol === "https:") return url;
  return url.protocol === "http:" && PLAIN_HTTP_HOSTS.has(url.hostname) ? url : null;
}

function summaryUrl(base: URL, window: ExternalDirectWindow): URL {
  const target = new URL(base);
  target.pathname = `${base.pathname.replace(/\/+$/, "")}/api/v1/summary`;
  target.search = new URLSearchParams({ ...window, granularity: "day" }).toString();
  return target;
}

function failureReason(error: unknown, timeout: AbortSignal): ExternalDirectUnavailableReason {
  if (timeout.aborted) return "timeout";
  if (error instanceof ExternalUsagePayloadError || error instanceof SyntaxError) return "invalid_payload";
  return error instanceof Error && "code" in error && error.code === "UnexpectedRedirect" ? "redirect" : "unreachable";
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
    const response = await fetch(summaryUrl(base, window), {
      redirect: "error", signal, headers: { accept: "application/json" },
    });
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
