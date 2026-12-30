import { expect, jest, spyOn, test } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fetchWithTransientRetry, wrapWithZeroOutputRefetch } from "../../src/lib/upstream-retry";

test("an HTTP-date Retry-After delays the next send until an SSE response may open", async () => {
  jest.useFakeTimers();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const controller = new AbortController();
  try {
    const start = Date.UTC(2030, 0, 1);
    jest.setSystemTime(start);
    let sends = 0;
    const pending = fetchWithTransientRetry(async () => ++sends === 1
      ? new Response(null, { status: 503, headers: { "Retry-After": new Date(start + 3000).toUTCString() } })
      : new Response("data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } }),
    { abortSignal: controller.signal });
    await nextTurn();
    jest.advanceTimersByTime(2999);
    await nextTurn();
    expect(sends).toBe(1);
    jest.advanceTimersByTime(1);
    expect(await (await pending).text()).toBe("data: [DONE]\n\n");
    expect(sends).toBe(2);
  } finally {
    controller.abort();
    warn.mockRestore();
    jest.useRealTimers();
  }
});

test("a 503 with Retry-After rejects the zero-output replacement without another send", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const reset = Object.assign(new Error("fixture reset"), { code: "ECONNRESET" });
  const original = new ReadableStream<Uint8Array>({ start(controller) { controller.error(reset); } });
  let discarded = false;
  let reconnects = 0;
  try {
    const stream = wrapWithZeroOutputRefetch(original, async () => {
      reconnects++;
      return new Response(new ReadableStream({ cancel() { discarded = true; } }), {
        status: 503, headers: { "Retry-After": "5", "Content-Type": "text/event-stream" },
      });
    }, { authorize: () => true });
    await expect(new Response(stream).text()).rejects.toBe(reset);
    expect(discarded).toBe(true);
    expect(reconnects).toBe(1);
  } finally { warn.mockRestore(); }
});
