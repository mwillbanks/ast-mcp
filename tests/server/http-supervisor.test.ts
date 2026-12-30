import { expect, test } from "bun:test";

import {
  decideHealth,
  superviseHttp,
  type SupervisorRuntime,
} from "../../src/server/http-supervisor";
import {
  createMockTime,
  deferred,
  flushMicrotasks,
} from "../support/mock-time";

const policy = { startupMs: 50, heartbeatMs: 5, staleMs: 20, graceMs: 10 };

test("startup and stale deadlines are inclusive and independent of RSS", () => {
  const state = {
    startedMs: 0,
    lastHeartbeatMs: 49,
    stopping: false,
    rssBytes: Number.MAX_SAFE_INTEGER,
  };
  expect(decideHealth(state, 49, policy)).toBe("wait");
  expect(decideHealth(state, 50, policy)).toBe("retire");
  const ready = { ...state, readyMs: 49 };
  expect(decideHealth(ready, 68, policy)).toBe("ready");
  expect(decideHealth(ready, 69, policy)).toBe("retire");
  expect(decideHealth({ ...ready, stopping: true }, 70, policy)).toBe("wait");
});

function fixture(rss: SupervisorRuntime["rss"] = async () => undefined) {
  const time = createMockTime();
  const exit = deferred<number>();
  const signals: unknown[] = [];
  const acknowledgments: unknown[] = [];
  const logs: string[] = [];
  const probe = deferred<void>();
  let notify!: Parameters<SupervisorRuntime["start"]>[1];
  let stop!: () => void;
  let starts = 0;
  const child = {
    pid: 123,
    exitCode: null,
    signalCode: null,
    connected: true,
    exited: exit.promise,
    kill(signal: unknown) {
      signals.push([123, signal]);
    },
    send(message: unknown) {
      acknowledgments.push(message);
    },
  };
  const runtime: SupervisorRuntime = {
    now: time.now,
    policy,
    start(options, onMessage) {
      starts++;
      expect(options.port).toBe(0);
      notify = onMessage;
      return child;
    },
    schedule(ms, cb) {
      const timer = time.timers.setTimeout(cb, ms);
      return () => time.timers.clearTimeout(timer);
    },
    rss,
    listen(callback) {
      stop = callback;
      return () => {};
    },
    log(line) {
      logs.push(line);
    },
    async probe(url, _timeoutMs, signal) {
      expect(url).toBe("http://127.0.0.1:1234/mcp");
      signal.addEventListener("abort", () => probe.reject(signal.reason), {
        once: true,
      });
      await probe.promise;
    },
  };
  const evidence: unknown[] = [];
  const result = superviseHttp(
    {
      port: 0,
      debug: true,
      log: {
        enabled: true,
        dropped: 0,
        write: (record) => evidence.push(record),
        async close() {},
      },
    },
    runtime,
  );
  let id = 0;
  return {
    child,
    time,
    exit,
    signals,
    acknowledgments,
    logs,
    evidence,
    probe,
    result,
    starts: () => starts,
    stop: () => stop(),
    bind: () => notify({ type: "listening", url: "http://127.0.0.1:1234/mcp" }),
    pulse: (sequence = ++id) =>
      notify({
        type: "pressure-heartbeat",
        id: sequence,
        buildVersion: "1",
        bunRevision: "2",
      }),
  };
}

test("duplicate heartbeats neither renew progress nor trigger another ACK", async () => {
  const f = fixture();
  f.bind();
  f.pulse();
  f.probe.resolve();
  await f.time.advanceBy(policy.staleMs - 1);
  f.pulse(1);
  expect(f.acknowledgments).toEqual([{ type: "ack", id: 1 }]);
  await f.time.advanceBy(1);
  expect(f.signals).toEqual([[123, "SIGTERM"]]);
  f.exit.resolve(0);
  expect(await f.result).not.toBe(0);
  expect(f.time.pending()).toBe(0);
});

test("failed heartbeat ACK retires the child before advertising readiness", async () => {
  const f = fixture();
  f.bind();
  f.probe.resolve();
  await flushMicrotasks();
  f.child.send = () => {
    throw new Error("closed IPC");
  };
  f.pulse();
  expect(f.logs.join(" ")).not.toContain("listening on");
  expect(f.logs.join(" ")).toContain("IPC disconnected");
  expect(f.signals).toEqual([[123, "SIGTERM"]]);
  f.exit.resolve(0);
  expect(await f.result).not.toBe(0);
  expect(f.time.pending()).toBe(0);
});

test("stop and exit retain both the latest and peak RSS samples", async () => {
  const readings = [400, 200];
  const f = fixture(async () => readings.shift());
  f.bind();
  f.pulse();
  f.probe.resolve();
  // Settle each asynchronous sampler before the next heartbeat check.
  await f.time.advanceBy(2 * policy.heartbeatMs);
  await f.time.advanceBy(policy.heartbeatMs);
  await f.time.advanceBy(policy.heartbeatMs);
  f.exit.resolve(0);
  expect(await f.result).not.toBe(0);
  for (const event of ["child_stop", "child_exit"])
    expect(f.evidence).toContainEqual(
      expect.objectContaining({ event, rss: 200, peakRss: 400 }),
    );
  expect(f.time.pending()).toBe(0);
});

test("a live listener without progress retires only its child and awaits forced exit", async () => {
  const f = fixture();
  f.bind();
  f.pulse();
  f.probe.resolve();
  await f.time.advanceBy(19);
  expect(f.signals).toEqual([]);
  await f.time.advanceBy(1);
  expect(f.signals).toEqual([[123, "SIGTERM"]]);
  expect(f.logs.join(" ")).toContain("stalled");
  expect(f.evidence).toContainEqual(
    expect.objectContaining({
      event: "child_stop",
      outcome: "stalled",
      childPid: 123,
      heartbeat: 1,
    }),
  );
  f.stop();
  f.stop();
  await f.time.advanceBy(9);
  expect(f.signals).toHaveLength(1);
  await f.time.advanceBy(1);
  expect(f.signals).toEqual([
    [123, "SIGTERM"],
    [123, "SIGKILL"],
  ]);
  f.exit.resolve(0);
  expect(await f.result).not.toBe(0);
  expect(f.evidence).toContainEqual(
    expect.objectContaining({
      event: "child_exit",
      status: 0,
      childPid: 123,
      heartbeat: 1,
    }),
  );
  expect(f.starts()).toBe(1);
  expect(f.time.pending()).toBe(0);
});

test("slow jobs with progress survive until explicit shutdown and never restart", async () => {
  const f = fixture();
  f.bind();
  f.pulse();
  f.probe.resolve();
  for (let i = 0; i < 8; i++) {
    await f.time.advanceBy(19);
    f.pulse();
  }
  expect(f.signals).toHaveLength(0);
  f.stop();
  f.stop();
  f.exit.resolve(0);
  expect(await f.result).toBe(0);
  expect(f.signals).toEqual([[123, "SIGTERM"]]);
  expect(f.starts()).toBe(1);
  expect(f.time.pending()).toBe(0);
});

test.each(["heartbeat", "negotiation"])(
  "readiness requires %s before the single startup deadline",
  async (missing) => {
    const f = fixture();
    f.bind();
    if (missing !== "heartbeat") f.pulse();
    if (missing !== "negotiation") f.probe.resolve();
    await f.time.advanceBy(49);
    expect(f.signals).toEqual([]);
    await f.time.advanceBy(1);
    expect(f.signals).toEqual([[123, "SIGTERM"]]);
    f.exit.resolve(0);
    expect(await f.result).not.toBe(0);
    expect(f.logs.join(" ")).not.toContain("ast-mcp: listening on");
    expect(f.time.pending()).toBe(0);
  },
);

test("IPC loss retires the child and an early exit cancels escalation", async () => {
  const f = fixture();
  f.bind();
  f.pulse();
  f.probe.resolve();
  await flushMicrotasks();
  f.child.connected = false;
  await f.time.advanceBy(5);
  expect(f.signals).toEqual([[123, "SIGTERM"]]);
  f.exit.resolve(1);
  expect(await f.result).toBe(1);
  expect(f.time.pending()).toBe(0);
});

test("requested shutdown preserves the child's nonzero cleanup status", async () => {
  const f = fixture();
  f.stop();
  f.exit.resolve(7);
  expect(await f.result).toBe(7);
  expect(f.time.pending()).toBe(0);
});
test("requested shutdown fails if the child needs forced termination", async () => {
  const f = fixture();
  f.stop();
  await f.time.advanceBy(policy.graceMs - 1);
  expect(f.signals).toEqual([[123, "SIGTERM"]]);
  await f.time.advanceBy(1);
  expect(f.signals).toEqual([
    [123, "SIGTERM"],
    [123, "SIGKILL"],
  ]);
  f.exit.resolve(0);
  expect(await f.result).not.toBe(0);
  expect(f.time.pending()).toBe(0);
});

test("unexpected clean exit still asks the service manager to restart", async () => {
  const f = fixture();
  f.exit.resolve(0);
  expect(await f.result).not.toBe(0);
  expect(f.logs.join(" ")).toContain("exited with status 0");
  expect(f.signals).toHaveLength(0);
  expect(f.time.pending()).toBe(0);
});

test("a stuck RSS sampler cannot delay retirement or start overlapping probes", async () => {
  const samples: number[] = [];
  const pending = deferred<number>();
  const f = fixture((pid) => {
    samples.push(pid);
    return pending.promise;
  });
  f.bind();
  f.pulse();
  f.probe.resolve();
  await f.time.advanceBy(20);
  expect(samples).toEqual([123]);
  expect(f.signals).toEqual([[123, "SIGTERM"]]);
  f.exit.resolve(0);
  expect(await f.result).not.toBe(0);
  pending.resolve(100);
  expect(f.time.pending()).toBe(0);
});
