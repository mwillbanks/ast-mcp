import { expect, spyOn, test } from "bun:test";
import { PassThrough } from "node:stream";

import {
  enableRuntimePressure,
  withPressurePhase,
} from "../../src/runtime/pressure";
import { BatchingStdioServerTransport } from "../../src/server/stdio";
import { deferred, flushMicrotasks } from "../support/mock-time";

test("stdio transport batches split JSON-RPC input and sends framed output", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const transport = new BatchingStdioServerTransport(stdin, stdout);
  const messages: unknown[] = [];
  let closed = false;
  transport.onmessage = (message) => messages.push(message);
  transport.onclose = () => {
    closed = true;
  };

  await transport.start();
  const payload = `${JSON.stringify([
    { id: 1, jsonrpc: "2.0", method: "ping" },
    { id: 2, jsonrpc: "2.0", method: "ping" },
  ])}\n`;
  const parse = JSON.parse;
  let parses = 0;
  const spy = spyOn(JSON, "parse").mockImplementation((text, reviver) => {
    if (typeof text === "string" && text.includes('"method":"ping"')) parses++;
    return parse(text, reviver);
  });
  try {
    stdin.write(payload.slice(0, 12));
    stdin.write(payload.slice(12));
    await Promise.resolve();
  } finally {
    spy.mockRestore();
  }
  expect(parses).toBe(1);
  expect(messages).toHaveLength(2);

  await transport.send({
    id: 3,
    jsonrpc: "2.0",
    result: {},
  } as never);
  expect(stdout.read()?.toString()).toContain('"id":3');

  await transport.close();
  expect(closed).toBeTrue();
  await expect(transport.send({} as never)).rejects.toThrow("closed");
});

test("stdio observes the complete input frame and starts reply at the actual write", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const transport = new BatchingStdioServerTransport(stdin, stdout);
  const started = deferred();
  const allowReply = deferred();
  const completed = deferred();
  const pressure = enableRuntimePressure(
    undefined,
    () => 15,
    () => ({ rss: 1, heapUsed: 2, external: 3 }),
  );
  transport.onmessage = () => {
    void withPressurePhase("file_read", "dispatch", async () => {
      started.resolve();
      await allowReply.promise;
    })
      .then(() => transport.send({ id: 1, jsonrpc: "2.0", result: {} }))
      .then(completed.resolve, completed.reject);
  };
  await transport.start();
  try {
    const frame = Buffer.from('{"id":1,"jsonrpc":"2.0","method":"ping"}\n');
    stdin.write(frame.subarray(0, 12));
    stdin.write(frame.subarray(12));
    await started.promise;
    expect(pressure.snapshot()).toMatchObject([
      { phase: "dispatch", outcome: "start", bytes: 64 },
    ]);
    allowReply.resolve();
    await completed.promise;
    expect(pressure.snapshot().slice(-2)).toMatchObject([
      { phase: "reply", outcome: "start", bytes: 64 },
      { phase: "reply", outcome: "ok", bytes: 64 },
    ]);
  } finally {
    allowReply.resolve();
    await completed.promise.catch(() => undefined);
    pressure.close();
    await transport.close();
  }
});

test("large aggregate chunks preserve small frames and fragmented UTF-8", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const transport = new BatchingStdioServerTransport(stdin, stdout);
  const messages: unknown[] = [];
  const errors: Error[] = [];
  const received = deferred();
  stdout.resume();
  transport.onmessage = (message) => {
    messages.push(message);
    void transport.send({ id: "é", jsonrpc: "2.0", result: {} });
    if (messages.length === 11_001) received.resolve();
  };
  transport.onerror = (error) => errors.push(error);
  await transport.start();
  const frame = Buffer.from(
    `${JSON.stringify({ id: "é", jsonrpc: "2.0", method: "ping", params: { padding: "x".repeat(1024) } })}\n`,
  );
  stdin.write(Buffer.concat(Array.from({ length: 11_000 }, () => frame)));
  const unicode = Buffer.from('{"id":"é","jsonrpc":"2.0","method":"ping"}\n');
  const split = unicode.indexOf(Buffer.from("é")) + 1;
  stdin.write(unicode.subarray(0, split));
  stdin.write(unicode.subarray(split));
  await received.promise;
  expect(messages).toHaveLength(11_001);
  expect(messages.at(-1)).toMatchObject({ id: "é" });
  expect(errors).toHaveLength(0);
  await transport.close();
});

test("oversized and malformed frames resynchronize without disconnecting", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let output = "";
  stdout.on("data", (chunk) => {
    output += chunk.toString();
  });
  const transport = new BatchingStdioServerTransport(stdin, stdout);
  const messages: unknown[] = [];
  const errors: Error[] = [];
  transport.onmessage = (message) => messages.push(message);
  transport.onerror = (error) => errors.push(error);
  await transport.start();
  stdin.write(Buffer.alloc(10 * 1024 * 1024, 120));
  expect(errors).toHaveLength(0);
  stdin.write("x");
  stdin.write(
    'discarded\nnot-json\n[]\n42\n{"id":9,"jsonrpc":"2.0","method":"ping"}\n',
  );
  expect(messages).toEqual([{ id: 9, jsonrpc: "2.0", method: "ping" }]);
  await flushMicrotasks();
  const responses = output
    .trim()
    .split("\n")
    .map((line: string) => JSON.parse(line));
  expect(
    responses.map(
      (response: { error: { code: number } }) => response.error.code,
    ),
  ).toEqual([-32700, -32700, -32600, -32600]);
  expect(errors).toHaveLength(4);
  await transport.send({ id: 9, jsonrpc: "2.0", result: {} } as never);
  await transport.close();
});

test("stdio serializes only one blocked write and keeps control messages live", async () => {
  const stdin = new PassThrough({ highWaterMark: 128 });
  const stdout = new PassThrough({ highWaterMark: 1 });
  const transport = new BatchingStdioServerTransport(stdin, stdout);
  const delivered: unknown[] = [];
  transport.onmessage = (message) => delivered.push(message);
  await transport.start();
  let renders = 0;
  const send = (id: number) =>
    transport.send({
      id,
      jsonrpc: "2.0",
      result: {
        get value() {
          renders++;
          return id;
        },
      },
    });
  const first = send(1);
  const second = send(2);
  const finished = Promise.allSettled([first, second]);
  try {
    const request = { id: 3, jsonrpc: "2.0", method: "tools/call" };
    const cancel = {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 1 },
    };
    const response = { id: 4, jsonrpc: "2.0", result: {} };
    stdin.write(JSON.stringify([request, { ...request, id: 1 }]) + "\n");
    stdin.write(JSON.stringify([cancel, response]) + "\n");
    expect(delivered).toEqual([cancel, response]);
    expect(renders).toBe(1);
    expect(stdin.isPaused()).toBeFalse();
    expect(stdout.listenerCount("drain")).toBe(1);
    expect(JSON.parse(stdout.read().toString()).id).toBe(1);
    await first;
    await flushMicrotasks();
    expect(renders).toBe(2);
    expect(delivered).toEqual([cancel, response]);
    expect(JSON.parse(stdout.read().toString()).id).toBe(2);
    await second;
    await flushMicrotasks();
    expect(delivered).toEqual([cancel, response, request]);
    expect(stdin.isPaused()).toBeFalse();
  } finally {
    await transport.close();
    await finished;
  }
});

test.each([false, true])(
  "stdio prioritizes later controls after saturation with a full frame budget: %s",
  async (full) => {
    const stdin = new PassThrough({ highWaterMark: 32 });
    const stdout = new PassThrough({ highWaterMark: 1 });
    const transport = new BatchingStdioServerTransport(stdin, stdout);
    const delivered: unknown[] = [];
    const resume = deferred();
    transport.onmessage = (message) => {
      delivered.push(message);
      if ("id" in message && message.id === 10) resume.resolve();
    };
    await transport.start();
    const send = transport.send({ id: 1, jsonrpc: "2.0", result: {} });
    const settled = Promise.allSettled([send]);
    try {
      const queued = {
        id: 9,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "file_write" },
      };
      const sibling = { ...queued, id: 10 };
      const frame = JSON.stringify([queued, sibling]);
      stdin.write((full ? frame.padEnd(10 * 1024 * 1024) : frame) + "\n");
      expect(stdin.isPaused()).toBe(full);
      await flushMicrotasks();
      expect(delivered).toEqual([]);
      const cancel = {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 9 },
      };
      const reply = { id: 20, jsonrpc: "2.0", result: {} };
      stdin.write(JSON.stringify(cancel) + "\n");
      stdin.write(JSON.stringify(reply) + "\n");
      await flushMicrotasks();
      await new Promise<void>((resolve) => process.nextTick(resolve));
      expect(delivered).toEqual([cancel, reply]);
      stdout.read();
      await send;
      await resume.promise;
      expect(delivered).toEqual([cancel, reply, sibling]);
    } finally {
      await transport.close();
      await settled;
    }
  },
);

test.each([false, true])(
  "full deferred frames admit controls and reject excess work in one chunk: %s",
  async (combined) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const transport = new BatchingStdioServerTransport(stdin, stdout);
    const delivered: unknown[] = [];
    transport.onmessage = (message) => delivered.push(message);
    const request = (id: number) => ({
      id,
      jsonrpc: "2.0",
      method: "tools/call",
    });
    const approval = { id: 1, jsonrpc: "2.0", result: { action: "accept" } };
    const cancel = (requestId: number) => ({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId },
    });
    const full = (items: unknown) =>
      JSON.stringify(items).padEnd(10 * 1024 * 1024) + "\n";
    const active = [1, 2, 3, 4].map(request);
    await transport.start();
    try {
      stdin.write(JSON.stringify(active) + "\n");
      const frames = [
        full([request(5), request(6), cancel(5)]),
        full(request(7)),
        full(request(1)),
        JSON.stringify(approval) + "\n",
      ];
      if (combined) stdin.write(frames.join(""));
      else for (const frame of frames) stdin.write(frame);
      await new Promise<void>((resolve) => process.nextTick(resolve));
      expect(delivered).toEqual([...active, cancel(5), approval]);
      expect(JSON.parse(stdout.read().toString())).toMatchObject({
        id: 1,
        error: { code: -32000, data: { retryable: true } },
      });
      stdin.write(JSON.stringify(cancel(6)) + "\n");
      stdin.write(full(request(8)));
      await new Promise<void>((resolve) => process.nextTick(resolve));
      expect(stdout.read()).toBeNull();
      await transport.send({ id: 1, jsonrpc: "2.0", result: {} });
      expect(delivered.slice(5)).toEqual([approval, cancel(6), request(7)]);
      await transport.send({ id: 2, jsonrpc: "2.0", result: {} });
      expect(delivered.at(-1)).toEqual(request(8));
    } finally {
      await transport.close();
    }
  },
);

test("a queued busy reply does not block approvals behind a full queue", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough({ highWaterMark: 1 });
  const transport = new BatchingStdioServerTransport(stdin, stdout);
  const delivered: unknown[] = [];
  transport.onmessage = (message) => delivered.push(message);
  const request = (id: number) => ({ id, jsonrpc: "2.0", method: "ping" });
  const active = [1, 2, 3, 4].map(request);
  await transport.start();
  stdin.write(JSON.stringify(active) + "\n");
  const blocked = transport.send({
    id: 1,
    jsonrpc: "2.0",
    method: "elicitation/create",
  });
  const settled = Promise.allSettled([blocked]);
  try {
    for (const id of [5, 6, 7])
      stdin.write(JSON.stringify(request(id)).padEnd(10 * 1024 * 1024) + "\n");
    await new Promise<void>((resolve) => process.nextTick(resolve));
    const approval = { id: 1, jsonrpc: "2.0", result: { action: "accept" } };
    stdin.write(JSON.stringify(approval) + "\n");
    await new Promise<void>((resolve) => process.nextTick(resolve));
    expect(delivered).toEqual([...active, approval]);
    expect(stdout.listenerCount("drain")).toBe(1);
    expect(JSON.parse(stdout.read().toString()).method).toBe(
      "elicitation/create",
    );
    await blocked;
    await flushMicrotasks();
    expect(JSON.parse(stdout.read().toString())).toMatchObject({
      id: 7,
      error: { code: -32000, data: { retryable: true } },
    });
    await new Promise<void>((resolve) => process.nextTick(resolve));
    expect(delivered).toEqual([...active, approval]);
  } finally {
    await transport.close();
    await settled;
  }
});

test("async admission examines buffered controls before resuming a full queue", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const transport = new BatchingStdioServerTransport(stdin, stdout);
  const delivered: unknown[] = [];
  const answered = deferred();
  transport.onmessage = (message) => {
    delivered.push(message);
    if ("result" in message) answered.resolve();
  };
  await transport.start();
  try {
    const requests = Array.from({ length: 6 }, (_, i) => ({
      id: i + 1,
      jsonrpc: "2.0",
      method: "tools/call",
    }));
    stdin.write(JSON.stringify(requests).padEnd(10 * 1024 * 1024) + "\n");
    expect(stdin.isPaused()).toBeTrue();
    const cancel = {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 5 },
    };
    const response = { id: 1, jsonrpc: "2.0", result: {} };
    await transport.send({
      id: 1,
      jsonrpc: "2.0",
      method: "elicitation/create",
    });
    expect(delivered).toEqual(requests.slice(0, 4));
    stdin.write(JSON.stringify(cancel) + "\n");
    await new Promise<void>((resolve) => process.nextTick(resolve));
    expect(delivered).toEqual([...requests.slice(0, 4), cancel]);
    stdin.write(JSON.stringify(response) + "\n");
    await answered.promise;
    expect(delivered).toEqual([...requests.slice(0, 4), cancel, response]);
    await transport.send({ id: 1, jsonrpc: "2.0", result: {} });
    expect(delivered).toEqual([
      ...requests.slice(0, 4),
      cancel,
      response,
      requests[5],
    ]);
    expect(stdin.listenerCount("readable")).toBe(0);
    // Readable updates flowing mode on the next tick after removing its
    // last readable listener. Verify normal delivery resumes as well.
    await new Promise<void>((resolve) => process.nextTick(resolve));
    expect(stdin.isPaused()).toBeFalse();
    const next = { id: 2, jsonrpc: "2.0", result: {} };
    stdin.write(JSON.stringify(next) + "\n");
    expect(delivered.at(-1)).toEqual(next);
  } finally {
    await transport.close();
  }
});

test("async handlers hold admission through terminal replies and repeated drains", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough({ highWaterMark: 1 });
  const transport = new BatchingStdioServerTransport(stdin, stdout);
  const gate = deferred();
  const requests: number[] = [];
  const controls: unknown[] = [];
  const sends: Promise<void>[] = [];
  transport.onmessage = (message) => {
    if (
      !("method" in message) ||
      message.method !== "tools/call" ||
      !("id" in message)
    ) {
      controls.push(message);
      return;
    }
    const id = Number(message.id);
    requests.push(id);
    if (id === 2) return; // The SDK does not reply to a cancelled request.
    sends.push(
      gate.promise.then(() =>
        transport.send({
          id,
          jsonrpc: "2.0",
          result: { content: "x".repeat(64 * 1024) },
        }),
      ),
    );
  };
  await transport.start();
  try {
    const batch = Array.from({ length: 20 }, (_, i) => ({
      id: i + 1,
      jsonrpc: "2.0",
      method: "tools/call",
    }));
    const blocked = transport.send({ id: 0, jsonrpc: "2.0", result: {} });
    stdin.write(JSON.stringify(batch) + "\n");
    expect(requests).toEqual([]);
    stdout.read();
    await blocked;
    expect(requests).toEqual([1, 2, 3, 4]);
    const cancel = {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 2 },
    };
    const response = { id: 1, jsonrpc: "2.0", result: {} };
    stdin.write(JSON.stringify([cancel, response]) + "\n");
    await flushMicrotasks();
    expect(controls).toEqual([cancel, response]);
    expect(requests).toEqual([1, 2, 3, 4, 5]);
    gate.resolve();
    await flushMicrotasks();
    expect(requests).toHaveLength(5);
    for (let index = 0; index < 19; index++) {
      expect(stdout.listenerCount("drain")).toBe(1);
      const reply = JSON.parse(stdout.read().toString());
      expect(reply.id).toBe(index === 0 ? 1 : index + 2);
      await sends[index];
      await flushMicrotasks();
      expect(requests.length).toBeLessThanOrEqual(index + 6);
    }
    expect(requests).toEqual(batch.map((item) => item.id));
    expect(stdout.listenerCount("drain")).toBe(0);
  } finally {
    gate.resolve();
    await transport.close();
    await Promise.allSettled(sends);
  }
});

test("invalid cancellation cannot remove a queued stdio request", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough({ highWaterMark: 1 });
  const transport = new BatchingStdioServerTransport(stdin, stdout);
  const requests: unknown[] = [];
  transport.onmessage = (message) => {
    if ("id" in message) requests.push(message);
  };
  await transport.start();
  try {
    const blocked = transport.send({ id: 1, jsonrpc: "2.0", result: {} });
    const queued = { id: 2, jsonrpc: "2.0", method: "ping" };
    const invalid = {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 2, reason: 42 },
    };
    stdin.write(JSON.stringify([queued, invalid]) + "\n");
    expect(requests).toEqual([]);
    stdout.read();
    await blocked;
    await flushMicrotasks();
    expect(requests).toEqual([queued]);
  } finally {
    await transport.close();
  }
});

test("malformed input applies backpressure while output is blocked", async () => {
  const stdin = new PassThrough({ highWaterMark: 32 });
  const stdout = new PassThrough({ highWaterMark: 1 });
  const transport = new BatchingStdioServerTransport(stdin, stdout);
  const delivered = deferred();
  let errors = 0;
  transport.onerror = () => {
    errors++;
  };
  transport.onmessage = () => delivered.resolve();
  await transport.start();
  const blocked = transport.send({ id: 1, jsonrpc: "2.0", result: {} });
  const settled = Promise.allSettled([blocked]);
  try {
    stdin.write("x\n".repeat(32));
    expect(stdin.isPaused()).toBeTrue();
    const before = errors;
    stdin.write("x\n".repeat(32));
    expect(errors).toBe(before);
    stdin.write('{"id":2,"jsonrpc":"2.0","method":"ping"}\n');
    let wire = "";
    stdout.on("data", (chunk) => {
      wire += chunk.toString();
    });
    await blocked;
    await delivered.promise;
    expect(errors).toBe(64);
    expect(
      wire
        .trim()
        .split("\n")
        .filter((line) => JSON.parse(line).error?.code === -32700),
    ).toHaveLength(64);
    expect(stdout.listenerCount("drain")).toBe(0);
  } finally {
    await transport.close();
    await settled;
  }
});

test("stdio never resumes a cancelled queued request after a broken pipe", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough({ highWaterMark: 1 });
  const transport = new BatchingStdioServerTransport(stdin, stdout);
  const delivered: unknown[] = [];
  transport.onmessage = (message) => delivered.push(message);
  await transport.start();
  const pending = Promise.allSettled(
    [1, 2, 3].map((id) => transport.send({ id, jsonrpc: "2.0", result: {} })),
  );
  const cancel = {
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 5 },
  };
  stdin.write(
    JSON.stringify([{ id: 5, jsonrpc: "2.0", method: "tools/call" }, cancel]) +
      "\n",
  );
  stdout.emit("error", new Error("broken pipe"));
  expect((await pending).map((result) => result.status)).toEqual([
    "rejected",
    "rejected",
    "rejected",
  ]);
  expect(delivered).toEqual([cancel]);
  expect(stdout.listenerCount("drain")).toBe(0);
});

test("EOF closes once and rejects writes waiting for drain", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough({ highWaterMark: 1 });
  const transport = new BatchingStdioServerTransport(stdin, stdout);
  let closes = 0;
  const ended = deferred<void>();
  transport.onclose = () => {
    closes += 1;
    ended.resolve();
  };
  await transport.start();
  const pending = transport.send({
    id: 1,
    jsonrpc: "2.0",
    result: {},
  } as never);
  const failure = pending.catch((error: Error) => error);
  stdin.end();
  await ended.promise;
  expect((await failure) as Error).toMatchObject({
    message: "Stdio transport is closed",
  });
  expect(closes).toBe(1);
  await transport.close();
  expect(closes).toBe(1);
  await expect(transport.start()).rejects.toThrow();
});

test("handler failures preserve request IDs and suppress notification responses", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const transport = new BatchingStdioServerTransport(stdin, stdout);
  transport.onmessage = () => {
    throw new Error("handler failed");
  };
  await transport.start();
  stdin.write(
    '[{"id":"request","jsonrpc":"2.0","method":"ping"},{"jsonrpc":"2.0","method":"notifications/initialized"}]\n',
  );
  const responses = stdout
    .read()
    .toString()
    .trim()
    .split("\n")
    .map((line: string) => JSON.parse(line));
  expect(responses).toEqual([
    {
      jsonrpc: "2.0",
      id: "request",
      error: { code: -32603, message: "Internal error" },
    },
  ]);
  await flushMicrotasks();
  const next: unknown[] = [];
  transport.onmessage = (message) => next.push(message);
  stdin.write('{"id":"request","jsonrpc":"2.0","method":"ping"}\n');
  expect(next).toHaveLength(1);
  await transport.close();
});

test("broken output closes transport and rejects pending writes", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough({ highWaterMark: 1 });
  const transport = new BatchingStdioServerTransport(stdin, stdout);
  const errors: Error[] = [];
  let closes = 0;
  transport.onerror = (error) => errors.push(error);
  transport.onclose = () => {
    closes += 1;
  };
  await transport.start();
  const pending = transport
    .send({ id: 1, jsonrpc: "2.0", result: {} } as never)
    .catch((error: Error) => error);
  stdout.emit("error", new Error("broken pipe"));
  expect(await pending).toBeInstanceOf(Error);
  expect(errors[0]?.message).toBe("broken pipe");
  expect(closes).toBe(1);
  await expect(transport.send({} as never)).rejects.toThrow("closed");
});
