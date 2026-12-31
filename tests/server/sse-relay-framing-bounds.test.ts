import { describe, expect, test } from "bun:test";
import {
  BoundedSseFrameBuffer,
  joinSseFrameBytes,
  maxSseFramesPerFeed,
  SseFrameCountLimitError,
  SseFrameTooLargeError,
} from "../../src/server/sse-frame-buffer";
import {
  composeSseBlockRewrites,
  createSseBlockBuffer,
  nextSseBlock,
  relaySseWithBlockRewrite,
  replaceSseDataPayload,
  sseDataPayload,
} from "../../src/server/sse-payload-rewrite";
import {
  createSseInspector,
  createSseTerminalOutputBoundary,
  relaySseWithFailedTail,
  relaySseWithHeartbeat,
  relayWithAbort,
  SseAggregateLimitError,
  trackSseForRequestLog,
} from "../../src/server/relay";
import { relaySseEagerBounded, type EagerRelayHooks } from "../../src/server/relay-eager";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

const enc = new TextEncoder();
const dec = new TextDecoder();

function streamOf(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++]!);
      else controller.close();
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    text += decoder.decode(value, { stream: true });
  }
}

function makeEagerHooks(rewriteBlocks?: (block: string) => readonly string[]): {
  hooks: EagerRelayHooks;
  terminals: string[];
  synthetics: Array<[string, string | undefined]>;
  cancels: number[];
  dones: number[];
} {
  const terminals: string[] = [];
  const synthetics: Array<[string, string | undefined]> = [];
  const cancels: number[] = [];
  const dones: number[] = [];
  const inspector = createSseInspector({ onTerminal: status => terminals.push(status) });
  return {
    hooks: {
      inspectChunk: chunk => inspector.feed(chunk),
      ...(rewriteBlocks ? { rewriteBlocks } : {}),
      finishInspection: () => inspector.finish(),
      disposeInspection: () => inspector.dispose(),
      sawTerminal: () => inspector.reported(),
      onSynthetic: (kind, reason) => synthetics.push([kind, reason]),
      onClientCancel: () => cancels.push(1),
      onDone: () => dones.push(1),
    },
    terminals,
    synthetics,
    cancels,
    dones,
  };
}

describe("SSE frame buffer framing and bounds", () => {
  test.each(["\n\n", "\r\n\r\n", "\r\r", "\r\n\n", "\n\r\n"])(
    "frames %j byte-by-byte across chunk boundaries with exact delimiter bytes",
    delimiter => {
      const framer = new BoundedSseFrameBuffer(1024);
      const wire = `: ping${delimiter}event: delta\r\ndata: part1\r\ndata: part2${delimiter}data: tail-no-eof-blank`;
      const bytes = enc.encode(wire);
      const emitted: string[] = [];
      for (let i = 0; i < bytes.length; i += 1) {
        for (const frame of framer.feed(bytes.subarray(i, i + 1))) {
          emitted.push(dec.decode(joinSseFrameBytes([frame.block, frame.delimiter])));
        }
      }
      const tail = dec.decode(framer.finish());
      expect(emitted.join("") + tail).toBe(wire);
      expect(tail).toBe("data: tail-no-eof-blank");
    },
  );

  test("preserves 2-, 3-, and 4-byte UTF-8 sequences split across chunks and EOF without blank line", () => {
    const sample = 'data: "café € 🚀"\n\ndata: "Ω 日本語 𝄞"';
    const bytes = enc.encode(sample);
    const framer = new BoundedSseFrameBuffer(1024);
    const blocks: string[] = [];
    for (let i = 0; i < bytes.length; i += 1) {
      for (const frame of framer.feed(bytes.subarray(i, i + 1))) {
        if (!frame.continuation) blocks.push(dec.decode(frame.block));
      }
    }
    blocks.push(dec.decode(framer.finish()));
    expect(blocks).toEqual(['data: "café € 🚀"', 'data: "Ω 日本語 𝄞"']);
    expect(sseDataPayload(blocks[0]!)).toBe('"café € 🚀"');
    expect(sseDataPayload(blocks[1]!)).toBe('"Ω 日本語 𝄞"');
  });

  test("rejects invalid maxFrameBytes and enforces exact byte and frame count bounds", () => {
    expect(() => new BoundedSseFrameBuffer(0)).toThrow(RangeError);
    expect(() => new BoundedSseFrameBuffer(-1)).toThrow(RangeError);
    expect(() => new BoundedSseFrameBuffer(1.5)).toThrow(RangeError);
    expect(() => new BoundedSseFrameBuffer(Number.NaN)).toThrow(RangeError);
    expect(maxSseFramesPerFeed(1)).toBe(1);

    const framer = new BoundedSseFrameBuffer(1024);
    expect(framer.feed(new Uint8Array(0))).toEqual([]);
    expect(framer.feed(enc.encode("a".repeat(1024) + "\n\n"))).toHaveLength(1);
    expect(() => framer.feed(enc.encode("\n\n".repeat(2)))).toThrow(SseFrameCountLimitError);
    expect(framer.pendingBytes).toBe(0);
    expect(framer.feed(enc.encode("data: after-dispose\n\n"))).toEqual([]);

    const tailOverflow = new BoundedSseFrameBuffer(4);
    expect(tailOverflow.feed(enc.encode("abcd\r"))).toEqual([]);
    expect(tailOverflow.pendingBytes).toBe(5);
    expect(() => tailOverflow.finish()).toThrow(SseFrameTooLargeError);
    expect(tailOverflow.pendingBytes).toBe(0);
  });

  test("keepalive comments and multi-line data fields parse and rewrite cleanly", () => {
    const commentBlock = ": keepalive ping\r\n: second comment";
    expect(sseDataPayload(commentBlock)).toBeNull();
    expect(replaceSseDataPayload(commentBlock, "ignored")).toBe(commentBlock);

    const multi = "event: msg\r\n: note\r\ndata: line-1\r\ndata:  line-2\r\ndata\r\nid: 7";
    expect(sseDataPayload(multi)).toBe("line-1\n line-2\n");
    expect(replaceSseDataPayload(multi, "a\nb")).toBe("event: msg\r\n: note\r\ndata: a\r\ndata: b\r\nid: 7");

    expect(nextSseBlock("data: one\r\ndata: two\r\n")).toBeNull();
    expect(nextSseBlock("data: one\r\n\r\ndata: two")).toEqual({
      block: "data: one",
      delimiter: "\r\n\r\n",
      rest: "data: two",
    });
  });
});

describe("terminal output boundary and relay continuation parity", () => {
  const completed = JSON.stringify({ type: "response.completed", response: { id: "r1", status: "completed", output: [] } });

  test("does not leak a stray LF continuation after a dropped frame or held premature DONE", () => {
    const droppedSafety = createSseTerminalOutputBoundary({ dropCodexSafetyBuffering: true });
    try {
      const part1 = droppedSafety.feed(enc.encode('data: {"type":"response.metadata","metadata":{"type":"safety_buffering"}}\r\n\r'));
      const part2 = droppedSafety.feed(enc.encode(`\ndata: ${completed}\r\n\r\n`));
      expect(dec.decode(part1)).toBe("");
      expect(dec.decode(part2)).toBe(`data: ${completed}\r\n\r\n`);
    } finally {
      droppedSafety.dispose();
    }

    const droppedUntyped = createSseTerminalOutputBoundary();
    try {
      const part1 = droppedUntyped.feed(enc.encode('data: {"error":{"message":"transient"}}\r\n\r'));
      const part2 = droppedUntyped.feed(enc.encode(`\ndata: ${completed}\r\n\r\n`));
      expect(dec.decode(part1)).toBe("");
      expect(dec.decode(part2)).toBe(`data: ${completed}\r\n\r\n`);
    } finally {
      droppedUntyped.dispose();
    }

    const heldDone = createSseTerminalOutputBoundary();
    try {
      const part1 = heldDone.feed(enc.encode("data: [DONE]\r\n\r"));
      const part2 = heldDone.feed(enc.encode(`\ndata: ${completed}\r\n\r\n`));
      expect(dec.decode(part1)).toBe("");
      expect(dec.decode(part2)).toBe(`data: ${completed}\r\n\r\ndata: [DONE]\r\n\r\n`);
    } finally {
      heldDone.dispose();
    }
  });

  test("enforces maxInputBytes, maxOutputBytes, and maxFrames bounds on terminal boundary", () => {
    expect(() => createSseTerminalOutputBoundary({ maxInputBytes: 0 })).toThrow(RangeError);
    expect(() => createSseTerminalOutputBoundary({ maxOutputBytes: -1 })).toThrow(RangeError);
    expect(() => createSseTerminalOutputBoundary({ maxFrames: 0 })).toThrow(RangeError);

    const byInput = createSseTerminalOutputBoundary({ maxInputBytes: 10 });
    expect(() => byInput.feed(enc.encode("data: 1234567890"))).toThrow(SseAggregateLimitError);
    byInput.dispose();

    const byOutput = createSseTerminalOutputBoundary({ maxOutputBytes: 8 });
    expect(() => byOutput.feed(enc.encode("data: 123456\n\n"))).toThrow(SseAggregateLimitError);
    byOutput.dispose();

    const byFrames = createSseTerminalOutputBoundary({ maxFrames: 1 });
    expect(() => byFrames.feed(enc.encode("data: a\n\ndata: b\n\n"))).toThrow(SseFrameCountLimitError);
    byFrames.dispose();
  });

  test("eager and tee block rewrites match byte-for-byte on multi-block split CR expansion", async () => {
    const chunks = [
      enc.encode('data: {"type":"expand"}\r\n\r'),
      enc.encode(`\ndata: ${completed}\r\n\r\n`),
    ];
    const expand = (block: string): readonly string[] =>
      block.includes('"expand"')
        ? ['data: {"type":"response.output_text.delta","delta":"a"}', 'data: {"type":"response.output_text.delta","delta":"b"}']
        : [block];
    const budget = createTestTranslatorBudget();
    try {
      const tee = await readAll(relaySseWithFailedTail(
        relaySseWithBlockRewrite(streamOf(chunks), expand, budget),
        new AbortController(),
      ));
      const { hooks } = makeEagerHooks(expand);
      const eager = await readAll(relaySseEagerBounded(streamOf(chunks), new AbortController(), hooks));
      expect(eager).toBe(tee);
      expect(eager).toContain('data: {"type":"response.output_text.delta","delta":"a"}\r\n\r\ndata: {"type":"response.output_text.delta","delta":"b"}\r\n\r\n');
    } finally {
      budget.dispose();
    }
  });

  test("eager flushRewriteTail skips empty EOF tail just like pull rewrite", async () => {
    const chunks = [enc.encode('data: {"type":"response.created"}\n\n')];
    const eagerCalls: string[] = [];
    const teeCalls: string[] = [];
    const budget = createTestTranslatorBudget();
    try {
      await readAll(relaySseWithFailedTail(
        relaySseWithBlockRewrite(streamOf(chunks), block => { teeCalls.push(block); return [block]; }, budget),
        new AbortController(),
      ));
      const { hooks } = makeEagerHooks(block => { eagerCalls.push(block); return [block]; });
      await readAll(relaySseEagerBounded(streamOf(chunks), new AbortController(), hooks));
      expect(eagerCalls).toEqual(teeCalls);
      expect(eagerCalls).toEqual(['data: {"type":"response.created"}']);
    } finally {
      budget.dispose();
    }
  });

  test("eager rewrite budget does not double-charge an empty decoded fragment from split UTF-8", async () => {
    const euro = enc.encode("€");
    const prefix = enc.encode("data: " + "x".repeat(40));
    const budget = createTestTranslatorBudget({ maxTurnBytes: 64 });
    try {
      const { hooks } = makeEagerHooks(block => [block]);
      const chunks = [
        prefix,
        euro.subarray(0, 1),
        euro.subarray(1),
        enc.encode(`\n\ndata: ${completed}\n\n`),
      ];
      const out = await readAll(relaySseEagerBounded(
        streamOf(chunks),
        new AbortController(),
        hooks,
        { rewriteBudget: budget },
      ));
      expect(out).toContain("€");
      expect(out).toContain("response.completed");
      expect(out).not.toContain("translation_buffer_limit");
      expect(budget.snapshot().currentBytes).toBe(0);
    } finally {
      budget.dispose();
    }
  });
});

describe("relay abort, cancel, and cleanup boundaries", () => {
  test("cancelling relaySseWithFailedTail during a pending read preserves onClientGone ownership without aborting upstream", async () => {
    const upstream = new AbortController();
    const clientGoneReasons: unknown[] = [];
    const syntheticTails: string[] = [];
    let sourceCancels = 0;
    const pullWaiting = Promise.withResolvers<void>();
    let pulled = 0;

    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled === 1) {
          controller.enqueue(enc.encode('data: {"type":"response.created"}\n\n'));
        } else {
          pullWaiting.resolve();
        }
      },
      cancel() {
        sourceCancels += 1;
      },
    });

    const relayed = relaySseWithFailedTail(
      source,
      upstream,
      reason => clientGoneReasons.push(reason),
      {
        upstreamError: "recorded error must not fire synthetic tail on cancel",
        onSyntheticTail: payload => syntheticTails.push(payload),
      },
    );
    const reader = relayed.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);

    const pendingRead = reader.read();
    await pullWaiting.promise;
    await reader.cancel("client disconnected");
    expect(await pendingRead).toEqual({ done: true, value: undefined });
    await Bun.sleep(0);

    expect(clientGoneReasons).toEqual(["client disconnected"]);
    expect(sourceCancels).toBe(1);
    expect(upstream.signal.aborted).toBe(false);
    expect(syntheticTails).toEqual([]);
  });

  test("relayWithAbort, trackSseForRequestLog, and relaySseWithHeartbeat settle cleanly on pending-read cancel", async () => {
    const pendingSource = () => {
      const pulled = Promise.withResolvers<void>();
      let cancels = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull() { pulled.resolve(); },
        cancel() { cancels += 1; },
      });
      return { stream, pulled: pulled.promise, cancels: () => cancels };
    };

    const s1 = pendingSource();
    const ac1 = new AbortController();
    const gone1: unknown[] = [];
    const r1 = relayWithAbort(s1.stream, ac1, reason => gone1.push(reason))!.getReader();
    const p1 = r1.read();
    await s1.pulled;
    await r1.cancel("bye-1");
    expect(await p1).toEqual({ done: true, value: undefined });
    expect(ac1.signal.aborted).toBe(false);
    expect(gone1).toEqual(["bye-1"]);
    expect(s1.cancels()).toBe(1);

    const s2 = pendingSource();
    const terminals2: string[] = [];
    let cancels2 = 0;
    const r2 = trackSseForRequestLog(s2.stream, status => terminals2.push(status), () => { cancels2 += 1; }).getReader();
    const p2 = r2.read();
    await s2.pulled;
    await r2.cancel("bye-2");
    expect(await p2).toEqual({ done: true, value: undefined });
    expect(terminals2).toEqual([]);
    expect(cancels2).toBe(1);
    expect(s2.cancels()).toBe(1);

    const s3 = pendingSource();
    const ac3 = new AbortController();
    const terminals3: string[] = [];
    let dones3 = 0;
    const r3 = relaySseWithHeartbeat(s3.stream, ac3, 60_000, status => terminals3.push(status), {
      onDone: () => { dones3 += 1; },
    })!.getReader();
    const p3 = r3.read();
    await s3.pulled;
    await r3.cancel("bye-3");
    expect(await p3).toEqual({ done: true, value: undefined });
    expect(ac3.signal.aborted).toBe(true);
    expect(terminals3).toEqual([]);
    expect(dones3).toBe(1);
    expect(s3.cancels()).toBe(1);
  });

  test("relaySseWithBlockRewrite stops emitting remaining expanded blocks if cancelled mid-emit", async () => {
    const budget = createTestTranslatorBudget();
    let reader!: ReadableStreamDefaultReader<Uint8Array>;
    let cancelPromise: Promise<void> | undefined;
    let outputCalls = 0;
    const frameHooks = {
      input() {},
      output() {
        outputCalls += 1;
        if (outputCalls === 1) cancelPromise = reader.cancel("mid-expansion cancel");
      },
      dispose() {},
    };
    try {
      const composed = composeSseBlockRewrites(() => ["data: first", "data: second", "data: third"]);
      const stream = relaySseWithBlockRewrite(
        streamOf([enc.encode("data: trigger\n\n")]),
        composed,
        budget,
        frameHooks,
      );
      reader = stream.getReader();
      await reader.read();
      await cancelPromise;
      expect(outputCalls).toBe(1);
      expect(budget.snapshot().currentBytes).toBe(0);
    } finally {
      budget.dispose();
    }
  });

  test("createSseBlockBuffer tracks endsWithLineFeed and releases budget on clear", () => {
    const budget = createTestTranslatorBudget();
    const buf = createSseBlockBuffer(budget);
    expect(buf.isEmpty()).toBe(true);
    expect(buf.endsWithLineFeed()).toBe(false);
    buf.append("data: hello\n");
    expect(buf.isEmpty()).toBe(false);
    expect(buf.endsWithLineFeed()).toBe(true);
    expect(buf.next()).toBeNull();
    buf.append("\n");
    expect(buf.next()).toEqual({ block: "data: hello", delimiter: "\n\n" });
    expect(buf.isEmpty()).toBe(true);
    expect(buf.endsWithLineFeed()).toBe(false);
    expect(budget.snapshot().currentBytes).toBe(0);
    buf.clear();
  });
});
