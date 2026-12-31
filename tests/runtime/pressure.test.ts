import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Worker } from "node:worker_threads";

import type {
  PatchStrategyContext,
  PreparedStrategyPatch,
} from "../../src/patch/strategy";
import { PatchPreparationPool } from "../../src/patch/strategy/worker-client";
import {
  createPressureHeartbeat,
  createPressureLog,
  enableRuntimePressure,
  type PressureHeartbeat,
  withPressurePhase,
} from "../../src/runtime/pressure";
import { createMockTime, deferred } from "../support/mock-time";

const memory = { rss: 4096, heapUsed: 256, external: 128 };

test("keeps exactly the newest 64 pressure transitions without retaining private input", () => {
  let ms = 0;
  const log = createPressureLog(
    () => ++ms,
    () => memory,
  );
  const secretPath = "/private/project/source.ts";
  for (let index = 0; index < 32; index++) {
    const complete = log.begin(secretPath, "read", 5);
    complete("ok");
  }
  log.begin("file_patch", "prepare", 9);
  const samples = log.snapshot();
  expect(samples).toHaveLength(64);
  expect(samples[0]?.id).toBe(2);
  expect(samples[0]).toMatchObject({
    ms: 2,
    tool: "unknown",
    phase: "read",
    bytes: 8,
    active: 0,
    queued: 0,
    outcome: "ok",
    ...memory,
  });
  expect(samples.at(-1)).toMatchObject({
    id: 65,
    tool: "file_patch",
    phase: "prepare",
    bytes: 16,
    outcome: "start",
  });
  expect(JSON.stringify(samples)).not.toContain(secretPath);
});

test("completes overlapping phases exactly once after their start samples are evicted", () => {
  const log = createPressureLog(
    () => 5,
    () => memory,
  );
  const completeCommit = log.begin("file_patch", "commit", 17);
  const overlapping = Array.from({ length: 64 }, () =>
    log.begin("file_hash", "read", 9),
  );
  expect(log.snapshot()).toHaveLength(64);
  expect(log.snapshot()[0]?.id).toBe(2);
  expect(log.snapshot().at(-1)?.active).toBe(65);

  completeCommit("committed");
  expect(log.snapshot().at(-1)).toMatchObject({
    id: 66,
    tool: "file_patch",
    phase: "commit",
    bytes: 32,
    active: 64,
    outcome: "committed",
  });
  completeCommit("rejected");
  expect(log.snapshot().at(-1)).toMatchObject({ id: 66, active: 64 });
  for (const complete of overlapping) complete("ok");
  expect(log.snapshot().at(-1)).toMatchObject({ id: 130, active: 0 });
});

test("records zero active operations after a gated rejection and disables collection on close", async () => {
  const gate = deferred<void>();
  const clock = createMockTime();
  expect(
    await withPressurePhase("file_read", "read", async () => "unobserved"),
  ).toBe("unobserved");
  const pressure = enableRuntimePressure(
    undefined,
    clock.monotonic,
    () => memory,
  );
  try {
    const result = withPressurePhase("file_read", "read", async () => {
      await gate.promise;
      throw new Error("private path in exception");
    });
    expect(pressure.snapshot().at(-1)?.active).toBe(1);
    gate.resolve();
    await expect(result).rejects.toThrow("private path in exception");
    const samples = pressure.snapshot();
    const activeAfterThrow = samples.at(-1)?.active;
    expect(activeAfterThrow).toBe(0);
    expect(samples.at(-1)?.outcome).toBe("rejected");
    expect(JSON.stringify(samples)).not.toContain("private path");
    pressure.close();
    await withPressurePhase("file_read", "read", async () => undefined);
    expect(pressure.snapshot()).toEqual([]);
  } finally {
    pressure.close();
  }
});

test("emits queue evidence while all preparation workers are stalled", async () => {
  const clock = createMockTime();
  const pressure = enableRuntimePressure(
    undefined,
    clock.monotonic,
    () => memory,
  );
  const retirement = deferred<number>();
  const secondStarted = deferred<void>();
  const workers: EventEmitter[] = [];
  const pool = new PatchPreparationPool({
    maxWorkers: 1,
    workerFactory: () => {
      const worker = new EventEmitter();
      workers.push(worker);
      return Object.assign(worker, {
        postMessage() {
          if (workers.length === 2) secondStarted.resolve();
        },
        terminate: () =>
          workers.length === 1 ? retirement.promise : Promise.resolve(0),
        unref() {},
      }) as unknown as Worker;
    },
  });
  const context: PatchStrategyContext = {
    aiderBlocks: [],
    astRules: [],
    capabilities: {
      effective: { aiderMatchers: [], patch: [], read: [] },
      filePath: "private.txt",
      generation: 0,
      intrinsic: { patch: [], read: [], search: [] },
      kind: "text",
      parseStatus: "unsupported",
      size: 5,
    },
    filePath: "private.txt",
    mode: 0o644,
    original: "input",
  };
  const abort = new AbortController();
  const lifetime = new AbortController();
  const patch: PreparedStrategyPatch = {
    candidate: "result",
    metadata: { strategy: "aider_block", operations: 1 },
  };
  const first = pool.prepare("aider_block", {
    ...context,
    signal: lifetime.signal,
  });
  const cancelled = pool.prepare("aider_block", {
    ...context,
    signal: abort.signal,
  });
  const second = pool.prepare("aider_block", {
    ...context,
    signal: lifetime.signal,
  });
  void Promise.allSettled([first, cancelled, second]);
  try {
    expect(workers).toHaveLength(1);
    expect(pressure.snapshot().at(-1)).toMatchObject({
      phase: "prepare",
      outcome: "start",
      queued: 2,
    });
    abort.abort();
    await expect(cancelled).rejects.toMatchObject({ code: "aborted" });
    expect(pressure.snapshot().at(-1)).toMatchObject({
      outcome: "rejected",
      queued: 1,
    });
    workers[0]!.emit("message", { ok: true, patch });
    await expect(first).resolves.toEqual(patch);
    expect(pressure.snapshot().at(-1)?.queued).toBe(1);
    retirement.resolve(0);
    await secondStarted.promise;
    expect(pressure.snapshot().at(-1)).toMatchObject({
      phase: "prepare",
      outcome: "ok",
      queued: 0,
    });
    workers[1]!.emit("message", { ok: true, patch });
    await expect(second).resolves.toEqual(patch);
    expect(pressure.snapshot().at(-1)?.active).toBe(0);
    expect(clock.pending()).toBe(0);
  } finally {
    abort.abort();
    lifetime.abort();
    retirement.resolve(0);
    pressure.close();
  }
});

test("bounds retained evidence while more phases are still active", async () => {
  const gate = deferred<void>();
  const pressure = enableRuntimePressure(
    undefined,
    () => 5,
    () => memory,
  );
  const operations = Array.from({ length: 80 }, () =>
    withPressurePhase("file_hash", "read", () => gate.promise),
  );
  try {
    expect(pressure.snapshot()).toHaveLength(64);
    expect(pressure.snapshot().at(-1)?.active).toBe(80);
    gate.resolve();
    await Promise.all(operations);
    expect(pressure.snapshot()).toHaveLength(64);
    expect(pressure.snapshot().at(-1)).toMatchObject({
      tool: "file_hash",
      phase: "read",
      active: 0,
    });
  } finally {
    gate.resolve();
    pressure.close();
  }
});

test("faulty diagnostic samplers and classifiers never change product outcomes", async () => {
  const diagnosticError = () => {
    throw new Error("diagnostic failure");
  };
  const productError = new Error("product failure");
  const pressure = enableRuntimePressure(
    diagnosticError,
    diagnosticError,
    diagnosticError,
  );
  try {
    await expect(
      withPressurePhase("file_hash", "read", async () => 4, {
        result: diagnosticError,
      }),
    ).resolves.toBe(4);
    await expect(
      withPressurePhase(
        "file_hash",
        "read",
        async () => {
          throw productError;
        },
        { error: diagnosticError },
      ),
    ).rejects.toBe(productError);
    expect(pressure.snapshot()).toHaveLength(4);
    expect(pressure.snapshot().at(-1)).toMatchObject({
      active: 0,
      outcome: "unknown",
      ms: 0,
      rss: 0,
      heapUsed: 0,
      external: 0,
    });
  } finally {
    pressure.close();
  }
});

test("allows only one outstanding heartbeat and treats a disconnected parent as optional", () => {
  const log = createPressureLog(
    () => 5,
    () => memory,
  );
  const messages: PressureHeartbeat[] = [];
  const heartbeat = createPressureHeartbeat((message) => {
    messages.push(message);
    if (messages.length === 3) throw new Error("parent disconnected");
  });
  const complete = log.begin("file_patch", "prepare", 1);
  heartbeat.publish(log.snapshot().at(-1)!);
  complete("ok");
  heartbeat.publish(log.snapshot().at(-1)!);
  heartbeat.pulse();
  heartbeat.acknowledge(0);
  expect(messages).toHaveLength(1);
  heartbeat.acknowledge(messages[0]!.id);
  expect(messages).toHaveLength(2);
  expect(messages[1]).toMatchObject({
    sample: { outcome: "ok" },
    buildVersion: expect.any(String),
    bunRevision: Bun.revision,
  });
  heartbeat.acknowledge(messages[1]!.id);
  heartbeat.pulse();
  heartbeat.pulse();
  expect(messages).toHaveLength(3);
  heartbeat.close();
});
