import { expect, test } from "bun:test";

import { collectBytes, pumpBytes } from "../../src/runtime/bounded-bytes.ts";
import { deferred } from "../support/mock-time.ts";

const overflow = () => new Error("too many bytes");

test("the collector copies reused views across page boundaries", async () => {
  const fragment = new Uint8Array(32_769);
  let index = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (index === 3) return controller.close();
        controller.enqueue(fragment.fill(++index));
      },
    },
    { highWaterMark: 0 },
  );
  const bytes = await collectBytes(stream, {
    limit: 3 * fragment.length,
    overflow,
  });
  expect(bytes.length).toBe(3 * fragment.length);
  for (let i = 0; i < 3; i++) {
    expect(bytes[i * fragment.length]).toBe(i + 1);
    expect(bytes[(i + 1) * fragment.length - 1]).toBe(i + 1);
  }
});

test("empty reads yield without counting against the limit or retaining fragments", async () => {
  let yields = 0;
  let index = -4096;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index === 256) return controller.close();
      controller.enqueue(index < 0 ? new Uint8Array() : Uint8Array.of(index));
      index++;
    },
  });
  const result = await collectBytes(stream, {
    overflow,
    limit: 256,
    yieldControl: async () => {
      yields++;
    },
  });
  expect(result).toEqual(Uint8Array.from({ length: 256 }, (_, i) => i));
  expect(yields).toBeGreaterThan(0);
  expect(stream.locked).toBeFalse();
});

test("sink backpressure prevents pulls and overflow never reaches the sink", async () => {
  let pulls = 0;
  let calls = 0;
  const started = deferred();
  const gate = deferred();
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(Uint8Array.of(++pulls));
      },
    },
    { highWaterMark: 0 },
  );
  const pending = pumpBytes(stream, { limit: 1, overflow }, async () => {
    calls++;
    started.resolve();
    await gate.promise;
  });
  await started.promise;
  expect(pulls).toBe(1);
  gate.resolve();
  await expect(pending).rejects.toThrow("too many bytes");
  expect(calls).toBe(1);
  expect(stream.locked).toBeFalse();
});

test.each(["pre-abort", "pending", "sink"])(
  "%s stops the producer once without waiting for cancellation",
  async (mode) => {
    let cancels = 0;
    let stops = 0;
    const started = deferred();
    const abort = new AbortController();
    const reason = new Error(mode);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        started.resolve();
        if (mode === "sink") controller.enqueue(Uint8Array.of(1));
      },
      cancel() {
        cancels++;
        return new Promise<void>(() => {});
      },
    });
    if (mode === "pre-abort") abort.abort(reason);
    const pending = pumpBytes(
      stream,
      {
        limit: 1,
        overflow,
        signal: abort.signal,
        abortProducer() {
          stops++;
        },
      },
      async () => {
        throw reason;
      },
    );
    if (mode === "pending") {
      await started.promise;
      abort.abort(reason);
    }
    await expect(pending).rejects.toBe(reason);
    expect(cancels).toBe(1);
    expect(stops).toBe(1);
    expect(stream.locked).toBeFalse();
  },
);
