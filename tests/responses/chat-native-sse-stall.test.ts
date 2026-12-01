import { describe, expect, jest, spyOn, test } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { nativeChatSse } from "../../src/server/chat-native-sse";
import { createTranslatorBudget } from "../../src/lib/translator-budget";

// The disabled-budget cases below exercise real silent gaps; the armed deadline uses a controlled clock.
describe("nativeChatSse stall budget", () => {
  const encoder = new TextEncoder();
  const makeBudget = () => createTranslatorBudget({ maxResidentBytes: 1 << 20, maxLiveTransientBytes: 1 << 20 });
  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

  function pushText(source: ReadableStreamDefaultController<Uint8Array>, text: string) {
    source.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`));
  }

  test("keepalives do not extend the idle deadline after a text delta", async () => {
    jest.useFakeTimers();
    let now = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    const tick = (ms: number) => { now += ms; jest.advanceTimersByTime(ms); };
    const budget = makeBudget();
    const abort = new AbortController();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const statuses: number[] = [];
    try {
      const body = new ReadableStream<Uint8Array>({ start(c) { source = c; } });
      const stream = nativeChatSse(body, {
        requestedModel: "mock/test-model", translatorBudget: budget, signal: abort.signal, stallTimeoutSec: 1,
        onUsage() {}, onTerminal(status) { statuses.push(status); },
      });
      const output = new Response(stream).text();
      await nextTurn();
      tick(600);
      pushText(source, "progress");
      await nextTurn();
      tick(700);
      source.enqueue(encoder.encode(": keepalive\n\n"));
      await nextTurn();
      tick(299);
      expect(statuses).toEqual([]);
      tick(1);
      await nextTurn();
      expect(statuses).toEqual([502]);
      const wire = await output;
      expect(wire).toContain("progress");
      expect(wire).toContain(": keepalive");
      expect(wire).toContain('"code":"upstream_stall_timeout"');
      expect(wire).not.toContain("[DONE]");
    } finally {
      abort.abort();
      budget.dispose();
      clock.mockRestore();
      jest.useRealTimers();
    }
  });

  test.each([
    ["data: [DONE]\n\ndata: {broken\n\n", 200, "[DONE]"],
    ["data: {broken\n\ndata: [DONE]\n\n", 502, "upstream_sse_invalid"],
    ["data: {", 502, "upstream_sse_unterminated"],
  ] as const)("a split terminal or invalid tail settles once: %j", async (tail, status, terminal) => {
    const budget = makeBudget();
    try {
      const statuses: number[] = [];
      const body = new ReadableStream<Uint8Array>({ start(c) {
        pushText(c, "visible prefix");
        c.enqueue(encoder.encode(tail.slice(0, 6)));
        c.enqueue(encoder.encode(tail.slice(6)));
        c.close();
      } });
      const stream = nativeChatSse(body, {
        requestedModel: "mock/test-model", translatorBudget: budget, signal: new AbortController().signal,
        onUsage() {}, onTerminal(value) { statuses.push(value); },
      });
      const wire = await new Response(stream).text();
      expect(wire).toContain("visible prefix");
      expect(wire).toContain(terminal);
      expect(wire).not.toContain("{broken");
      expect(wire.includes("[DONE]")).toBe(status === 200);
      expect(statuses).toEqual([status]);
    } finally {
      budget.dispose();
    }
  });

  test("a disabled budget (stallTimeoutSec: 0) survives a silent gap and completes", async () => {
    // Regression: a 0 budget used to resolve to a 1s floor and, for the pull deadline, expire on
    // the first read — cutting a silent local model almost immediately. Disabled must mean the
    // pull waits indefinitely (Infinity deadline) for the next byte.
    const budget = makeBudget();
    const abort = new AbortController();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(c) { source = c; } });
    let terminalStatus = 0;

    const stream = nativeChatSse(body, {
      requestedModel: "mock/test-model",
      translatorBudget: budget,
      signal: abort.signal,
      stallTimeoutSec: 0,
      onUsage() {},
      onTerminal(status) { terminalStatus = status; },
    });

    const outputPromise = new Response(stream).text();
    // Stay silent well past any sub-second armed window, then deliver and close.
    await delay(120);
    pushText(source, "late but healthy");
    source.close();

    const result = await outputPromise;
    budget.dispose();

    expect(result).toContain("late but healthy");
    expect(result).toContain("data: [DONE]");
    expect(result).not.toContain("upstream_stall");
    expect(terminalStatus).toBe(200);
  });

  test("an unset budget on a local upstream is disabled and survives a silent gap", async () => {
    const budget = makeBudget();
    const abort = new AbortController();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(c) { source = c; } });

    const stream = nativeChatSse(body, {
      requestedModel: "mock/test-model",
      translatorBudget: budget,
      signal: abort.signal,
      localUpstream: true, // stallTimeoutSec unset → disabled for local
      onUsage() {},
      onTerminal() {},
    });

    const outputPromise = new Response(stream).text();
    await delay(120);
    pushText(source, "slow local token");
    source.close();

    const result = await outputPromise;
    budget.dispose();

    expect(result).toContain("slow local token");
    expect(result).not.toContain("upstream_stall");
  });
});
