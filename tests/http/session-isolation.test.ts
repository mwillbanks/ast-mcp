import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import {
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  type WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";

import type { ResolvedConfig } from "../../src/config";
import { configRegistry } from "../../src/config/registry";
import { startHttpServer } from "../../src/http";
import { enableRuntimePressure } from "../../src/runtime/pressure";
import { Telemetry } from "../../src/runtime/telemetry";
import * as lifecycle from "../../src/server/lifecycle";
import { httpRequestSignal } from "../../src/tools/configured";
import {
  createMockTime,
  deferred,
  flushMicrotasks,
  type MockTime,
} from "../support/mock-time";

let time: MockTime;
afterEach(() => configRegistry.close());
beforeEach(() => {
  time = createMockTime();
});

const headers = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
  "mcp-protocol-version": "2025-06-18",
};
async function initialize(url: URL) {
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "session-isolation", version: "1" },
      },
    }),
  });
  await response.text();
  expect(response.status).toBe(200);
  return response.headers.get("mcp-session-id")!;
}
async function ping(url: URL, id: string) {
  const response = await fetch(url, {
    method: "POST",
    headers: { ...headers, "mcp-session-id": id },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
  });
  await response.text();
  return response.status;
}
test.each(["legacy", "modern"])(
  "%s HTTP emits the reply phase only at terminal frame send",
  async (era) => {
    const started = deferred();
    const release = deferred();
    const original = lifecycle.createServer;
    const injected = spyOn(lifecycle, "createServer").mockImplementation(
      (...args) => {
        const server = original(...args);
        server.registerTool(
          "pressure-test",
          { description: "Wait for the test gate" },
          async () => {
            started.resolve();
            await release.promise;
            return { content: [{ type: "text", text: "terminal result" }] };
          },
        );
        return server;
      },
    );
    const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
    const url = new URL("/mcp", server.url);
    const body = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "pressure-test", arguments: {} } as Record<
        string,
        unknown
      >,
    };
    let requestHeaders: Record<string, string>;
    if (era === "legacy") {
      const id = await initialize(url);
      requestHeaders = { ...headers, "mcp-session-id": id };
      await fetch(url, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
      });
    } else {
      requestHeaders = {
        ...headers,
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "pressure-test",
      };
      body.params._meta = {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": {
          name: "pressure-test",
          version: "test",
        },
        "io.modelcontextprotocol/clientCapabilities": {},
      };
    }
    const pressure = enableRuntimePressure(undefined, time.monotonic, () => ({
      rss: 1,
      heapUsed: 2,
      external: 3,
    }));
    const request = fetch(url, {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify(body),
    }).then((response) => response.text());
    try {
      await Promise.race([
        started.promise,
        request.then((text) => {
          throw new Error(`Tool did not reach its gate: ${text}`);
        }),
      ]);
      expect(
        pressure.snapshot().every((sample) => sample.phase !== "reply"),
      ).toBeTrue();
      await time.advanceBy(60_000);
      release.resolve();
      const wire = await request;
      expect(wire).toContain("terminal result");
      expect(wire).not.toContain(": keepalive");
      expect(
        pressure.snapshot().filter((sample) => sample.phase === "reply"),
      ).toMatchObject([{ outcome: "start" }, { outcome: "ok" }]);
    } finally {
      release.resolve();
      await request.catch(() => undefined);
      pressure.close();
      await server.close();
      injected.mockRestore();
    }
  },
);

test("HTTP servers isolate sessions and close only their own resources", async () => {
  const signals = [
    "SIGTERM",
    "SIGINT",
    "SIGHUP",
    "uncaughtException",
    "unhandledRejection",
  ] as const;
  const before = signals.map((name) => process.listenerCount(name));
  const first = await startHttpServer({ host: "127.0.0.1", port: 0 });
  const second = await startHttpServer({ host: "127.0.0.1", port: 0 });
  const firstUrl = new URL("/mcp", first.url);
  const secondUrl = new URL("/mcp", second.url);
  try {
    const firstId = await initialize(firstUrl);
    const secondId = await initialize(secondUrl);
    expect(firstId).not.toBe(secondId);
    expect(await ping(firstUrl, firstId)).toBe(200);
    expect(await ping(secondUrl, firstId)).toBe(404);
    expect(await ping(firstUrl, secondId)).toBe(404);
    const close = first.close();
    expect(first.close()).toBe(close);
    await close;
    expect(await ping(secondUrl, secondId)).toBe(200);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
  expect(signals.map((name) => process.listenerCount(name))).toEqual(before);
});

test("shutdown releases a legacy server awaiting connection and rejects late registration", async () => {
  const original = lifecycle.createServer;
  const started = deferred<void>();
  const release = deferred<void>();
  const connected = deferred<void>();
  const lateClosed = deferred<void>();
  let released = false;
  let closes = 0;
  let transportCloses = 0;
  const injected = spyOn(lifecycle, "createServer").mockImplementation(
    (...args) => {
      const server = original(...args);
      const connect = server.connect.bind(server);
      const close = server.close.bind(server);
      server.connect = async (...connectionArgs) => {
        const transport = connectionArgs[0];
        const closeTransport = transport.close.bind(transport);
        transport.close = async () => {
          transportCloses++;
          await closeTransport();
        };
        started.resolve();
        await release.promise;
        try {
          return await connect(...connectionArgs);
        } finally {
          connected.resolve();
        }
      };
      server.close = async () => {
        closes++;
        await close();
        if (released) lateClosed.resolve();
      };
      return server;
    },
  );
  const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
  const request = fetch(new URL("/mcp", server.url), {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "pending-initialize", version: "1" },
      },
    }),
  }).then(
    async (response) => {
      await response.text();
      return response.status;
    },
    () => 503,
  );
  try {
    await Promise.race([
      started.promise,
      request.then(() => {
        throw new Error("setup did not start");
      }),
    ]);
    await server.close();
    expect(closes).toBeGreaterThan(0);
    expect(await request).toBe(503);
    const beforeLateConnection = closes;
    released = true;
    release.resolve();
    await connected.promise;
    await lateClosed.promise;
    expect(closes).toBeGreaterThan(beforeLateConnection);
    expect(transportCloses).toBeGreaterThan(0);
  } finally {
    release.resolve();
    await server.close();
    injected.mockRestore();
  }
});

const failureInitialization = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "http-faults", version: "1" },
  },
});
test("an uninitialized legacy request releases its temporary server", async () => {
  const original = lifecycle.createServer;
  let closed = 0;
  const injected = spyOn(lifecycle, "createServer").mockImplementation(
    (...args) => {
      const server = original(...args);
      const close = server.close.bind(server);
      server.close = async () => {
        closed++;
        await close();
      };
      return server;
    },
  );
  const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
  try {
    const response = await fetch(new URL("/mcp", server.url), {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    await response.text();
    expect(response.status).toBe(400);
    expect(closed).toBeGreaterThan(0);
  } finally {
    await server.close();
    injected.mockRestore();
  }
});
test("setup errors preserve the original failure and report cleanup failures", async () => {
  const original = lifecycle.createServer;
  const injected = spyOn(lifecycle, "createServer").mockImplementation(
    (...args) => {
      const server = original(...args);
      const close = server.close.bind(server);
      server.connect = async () => {
        throw new Error("setup failure");
      };
      server.close = async () => {
        await close();
        throw "cleanup failure";
      };
      return server;
    },
  );
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
  const failures: unknown[] = [];
  // Bun accepts partial reload options while its declarations require a full server configuration.
  server.reload({
    error: (error: Error) => {
      failures.push(error);
      return new Response(null, { status: 500 });
    },
  } as Parameters<typeof server.reload>[0]);
  try {
    const response = await fetch(new URL("/mcp", server.url), {
      method: "POST",
      headers,
      body: failureInitialization,
    });
    await response.text();
    expect(response.status).toBe(500);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ message: "setup failure" });
    expect(
      stderr.mock.calls.some(([message]) =>
        String(message).includes("HTTP setup cleanup failed: cleanup failure"),
      ),
    ).toBe(true);
  } finally {
    await server.close();
    stderr.mockRestore();
    injected.mockRestore();
  }
});
test.each([0, 1, 3])(
  "HTTP reports one unscoped process failure with %i sessions and does not borrow consent",
  async (count) => {
    let report: Parameters<typeof lifecycle.installProcessFailureHandlers>[3];
    const failureHook = spyOn(
      lifecycle,
      "installProcessFailureHandlers",
    ).mockImplementation((_shutdown, _target, _deadline, reporter) => {
      report = reporter;
      return () => {};
    });
    const observed = spyOn(Telemetry.prototype, "reportException");
    const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
    try {
      for (let i = 0; i < count; i++) await initializeLegacySession(server);
      const error = new Error("process failure");
      report!(error);
      expect(observed).toHaveBeenCalledTimes(1);
      expect(observed).toHaveBeenCalledWith(error);
      const reporter = observed.mock.contexts[0] as Telemetry;
      expect(reporter.delivery).toMatchObject({
        processFailures: 1,
        admitted: 0,
        attempted: 0,
      });
    } finally {
      await server.close();
      observed.mockRestore();
      failureHook.mockRestore();
    }
  },
);

test("HTTP process reports use only the failing session's policy", async () => {
  let report: Parameters<typeof lifecycle.installProcessFailureHandlers>[3];
  const hook = spyOn(
    lifecycle,
    "installProcessFailureHandlers",
  ).mockImplementation((_close, _host, _ms, reporter) => {
    report = reporter;
    return () => {};
  });
  const original = lifecycle.createServer;
  const controllers: Telemetry[] = [];
  const captures: boolean[] = [];
  const injected = spyOn(lifecycle, "createServer").mockImplementation(
    (config, options, execution, settings) => {
      const enabled = controllers.length === 0;
      const server = original(
        config,
        {
          ...options,
          globalEnabled: async () => true,
          yieldToEventLoop: async () => {},
          loadSdk: async () => () => ({
            captureToolCall() {},
            capture() {
              captures.push(enabled);
            },
            async shutdown() {},
          }),
        },
        execution,
        settings,
      );
      controllers.push(server.telemetry);
      const connect = server.connect.bind(server);
      server.connect = (transport) => {
        const http = transport as WebStandardStreamableHTTPServerTransport;
        const handle = http.handleRequest.bind(http);
        http.handleRequest = (...args) =>
          server.telemetry.run("file_read", async () => {
            server.telemetry.select({
              telemetry: { enabled, globalEnabled: true },
            } as ResolvedConfig);
            report!(new Error("private failure"));
            return handle(...args);
          });
        return connect(transport);
      };
      return server;
    },
  );
  const http = await startHttpServer({ host: "127.0.0.1", port: 0 });
  try {
    await initializeLegacySession(http);
    await initializeLegacySession(http);
  } finally {
    await http.close();
    injected.mockRestore();
    hook.mockRestore();
  }
  expect(
    controllers.map((controller) => controller.delivery.processFailures),
  ).toEqual([1, 1]);
  expect(captures).toEqual([true]);
});

const legacyInitialization = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "http-lifecycle", version: "1" },
  },
});
async function initializeLegacySession(
  server: Awaited<ReturnType<typeof startHttpServer>>,
) {
  const response = await fetch(new URL("/mcp", server.url), {
    method: "POST",
    headers,
    body: legacyInitialization,
  });
  await response.text();
  expect(response.status).toBe(200);
  return response.headers.get("mcp-session-id")!;
}
async function legacyRequest(
  server: Awaited<ReturnType<typeof startHttpServer>>,
  method: string,
  sessionId?: string,
) {
  const response = await fetch(new URL("/mcp", server.url), {
    method,
    headers: {
      ...headers,
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
  });
  await response.text();
  return response.status;
}

test.each(["legacy", "modern"])(
  "%s HTTP parses one file_hash envelope once",
  async (era) => {
    const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
    const url = new URL("/mcp", server.url);
    const parse = JSON.parse;
    const marker = "single-parse-envelope";
    let markerParses = 0;
    const spy = spyOn(JSON, "parse").mockImplementation((text, reviver) => {
      if (
        typeof text === "string" &&
        text.includes(marker) &&
        text.includes('"method":"tools/call"')
      )
        markerParses++;
      return parse(text, reviver);
    });
    try {
      const modern = era === "modern";
      const requestHeaders = modern
        ? {
            ...headers,
            "mcp-protocol-version": "2026-07-28",
            "mcp-method": "tools/call",
            "mcp-name": "file_hash",
          }
        : { ...headers, "mcp-session-id": await initialize(url) };
      const response = await fetch(url, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: marker,
          method: "tools/call",
          params: {
            name: "file_hash",
            arguments: { filePaths: [import.meta.path] },
            _meta: modern
              ? {
                  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                  "io.modelcontextprotocol/clientInfo": {
                    name: "marker",
                    version: "1",
                  },
                  "io.modelcontextprotocol/clientCapabilities": {},
                }
              : undefined,
          },
        }),
      });
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(body).toContain(marker);
      expect(body).toContain('"structuredContent"');
      expect(body).toContain('"status":"fulfilled"');
      expect(markerParses).toBe(1);
    } finally {
      spy.mockRestore();
      await server.close();
    }
  },
);

test("a stalled SSE batch retains one frame and cannot starve a peer session", async () => {
  const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
  const url = new URL("/mcp", server.url);
  const id = await initialize(url);
  const peer = await initialize(url);
  const first = deferred();
  let replies = 0;
  const pressure = enableRuntimePressure(
    (sample) => {
      if (sample.phase === "reply" && sample.outcome === "ok") {
        replies++;
        first.resolve();
      }
    },
    time.monotonic,
    () => ({ rss: 1, heapUsed: 2, external: 3 }),
  );
  try {
    const response = await server.fetch(
      new Request(url.href, {
        method: "POST",
        headers: { ...headers, "mcp-session-id": id },
        body: JSON.stringify(
          [2, 3, 4].map((id) => ({ jsonrpc: "2.0", method: "ping", id })),
        ),
      }),
    );
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    await first.promise;
    expect(await ping(url, peer)).toBe(200);
    expect(replies).toBe(2);
    const events = (await response.text())
      .split("\n")
      .filter((line) => line.startsWith("data: {"));
    expect(events.map((line) => JSON.parse(line.slice(6)).id).sort()).toEqual([
      2, 3, 4,
    ]);
    expect(replies).toBe(4);
  } finally {
    pressure.close();
    await server.close();
  }
});

test("an unread SSE batch defers later tool execution until each terminal event is pulled", async () => {
  const start = deferred();
  const release = deferred();
  const second = deferred();
  let calls = 0;
  const create = lifecycle.createServer;
  const spy = spyOn(lifecycle, "createServer").mockImplementation((...args) => {
    const instance = create(...args);
    instance.registerTool("bounded-batch", {}, async () => {
      calls++;
      if (calls === 1) {
        start.resolve();
        await release.promise;
      } else second.resolve();
      return { content: [{ type: "text" as const, text: "result" }] };
    });
    return instance;
  });
  const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
  try {
    const url = new URL("/mcp", server.url);
    const id = await initialize(url);
    const response = await server.fetch(
      new Request(url.href, {
        method: "POST",
        headers: { ...headers, "mcp-session-id": id },
        body: JSON.stringify(
          [2, 3, 4].map((id) => ({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: "bounded-batch", arguments: {} },
          })),
        ),
      }),
    );
    const reader = response.body!.getReader();
    await start.promise;
    await flushMicrotasks();
    expect(calls).toBe(1);
    release.resolve();
    await time.advanceBy(60_000);
    expect(calls).toBe(1);
    const frame = await reader.read();
    expect(new TextDecoder().decode(frame.value)).toContain('"id":2');
    await second.promise;
    expect(calls).toBe(2);
    await reader.cancel();
    await flushMicrotasks();
    expect(calls).toBe(2);
    expect(await ping(url, id)).toBe(200);
  } finally {
    release.resolve();
    await server.close();
    spy.mockRestore();
  }
});

test("a separate POST cancels an active batch tool without stranding its sibling", async () => {
  const started = deferred<AbortSignal>();
  const release = deferred();
  const create = lifecycle.createServer;
  const hook = spyOn(lifecycle, "createServer").mockImplementation(
    (...args) => {
      const instance = create(...args);
      instance.registerTool("cancel-active", {}, async (context) => {
        started.resolve(context.mcpReq.signal);
        await release.promise;
        return { content: [{ type: "text", text: "late result" }] };
      });
      return instance;
    },
  );
  const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
  try {
    const url = new URL("/mcp", server.url);
    const session = await initialize(url);
    const post = (body: unknown) =>
      server.fetch(
        new Request(url.href, {
          method: "POST",
          headers: { ...headers, "mcp-session-id": session },
          body: JSON.stringify(body),
        }),
      );
    const response = await post([
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "cancel-active", arguments: {} },
      },
      { jsonrpc: "2.0", id: 3, method: "ping" },
    ]);
    const signal = await started.promise;
    const reader = response.body!.getReader();
    let received = false;
    const first = reader.read().then((frame) => {
      received = true;
      return frame;
    });
    const cancel = {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 2 },
    };
    for (const requestId of [2, 3]) {
      const invalid = { ...cancel, params: { requestId, reason: 42 } };
      expect((await post(invalid)).status).toBe(202);
      await flushMicrotasks();
      expect(signal.aborted).toBeFalse();
      expect(received).toBeFalse();
    }
    expect((await post(cancel)).status).toBe(202);
    await flushMicrotasks();
    expect(signal.aborted).toBeTrue();
    expect(received).toBeTrue();
    expect(new TextDecoder().decode((await first).value)).toContain('"id":2');
    expect((await post(cancel)).status).toBe(202);
    const sibling = new TextDecoder().decode((await reader.read()).value);
    expect(sibling).toContain('"id":3');
    expect(sibling).toContain('"result"');
    release.resolve();
    expect((await reader.read()).done).toBeTrue();
  } finally {
    release.resolve();
    await server.close();
    hook.mockRestore();
  }
});

test("cancelling an unread legacy SSE body aborts its work", async () => {
  const started = deferred<AbortSignal>();
  const released = deferred();
  const create = lifecycle.createServer;
  const spy = spyOn(lifecycle, "createServer").mockImplementation((...args) => {
    const instance = create(...args);
    instance.registerTool("wait-for-reader", {}, async () => {
      const signal = httpRequestSignal.getStore();
      if (!signal) throw new Error("Missing request signal");
      started.resolve(signal);
      await released.promise;
      return { content: [] };
    });
    return instance;
  });
  const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
  try {
    const url = new URL("/mcp", server.url);
    const id = await initialize(url);
    const response = await server.fetch(
      new Request(url.href, {
        method: "POST",
        headers: { ...headers, "mcp-session-id": id },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "wait-for-reader", arguments: {} },
        }),
      }),
    );
    const signal = await started.promise;
    expect(signal.aborted).toBeFalse();
    await response.body?.cancel();
    expect(signal.aborted).toBeTrue();
    released.resolve();
    expect(await ping(url, id)).toBe(200);
  } finally {
    released.resolve();
    await server.close();
    spy.mockRestore();
  }
});

test("HTTP preserves SDK POST body limits and negotiation failures", async () => {
  const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
  const url = new URL("/mcp", server.url);
  try {
    const id = await initialize(url);
    for (const [body, extra, status] of [
      ["", {}, 400],
      ["{", {}, 400],
      ["null", {}, 400],
      ["x".repeat(DEFAULT_MAX_REQUEST_BODY_SIZE + 1), {}, 413],
      [
        "x".repeat(DEFAULT_MAX_REQUEST_BODY_SIZE + 1),
        { "content-type": "text/plain" },
        415,
      ],
      ["{}", { "content-type": "text/plain" }, 415],
      [legacyInitialization, { accept: "application/json" }, 406],
    ] as const) {
      const response = await fetch(url, {
        method: "POST",
        headers: { ...headers, "mcp-session-id": id, ...extra },
        body,
      });
      await response.text();
      expect(response.status).toBe(status);
    }
    expect(await ping(url, id)).toBe(200);
  } finally {
    await server.close();
  }
});

test("legacy endpoint validates methods and releases deleted sessions", async () => {
  const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
  try {
    expect(await legacyRequest(server, "GET")).toBe(400);
    expect(await legacyRequest(server, "DELETE")).toBe(400);
    expect(await legacyRequest(server, "PUT")).toBe(405);
    expect((await fetch(new URL("/absent", server.url))).status).toBe(404);
    const id = await initializeLegacySession(server);
    expect(await legacyRequest(server, "DELETE", id)).toBe(200);
    expect(await legacyRequest(server, "GET", id)).toBe(404);
  } finally {
    await server.close();
  }
});

test("idle sessions expire without closing an active server", async () => {
  const before = {
    timeout: process.env.AST_MCP_SESSION_TIMEOUT_MS,
    sweep: process.env.AST_MCP_SESSION_SWEEP_INTERVAL_MS,
  };
  process.env.AST_MCP_SESSION_TIMEOUT_MS = "10";
  process.env.AST_MCP_SESSION_SWEEP_INTERVAL_MS = "5";
  const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
  try {
    const id = await initializeLegacySession(server);
    await time.advanceBy(10);
    // The idle policy expires strictly after the configured deadline.
    const beforeDeadline = await fetch(new URL("/mcp", server.url), {
      method: "POST",
      headers: { ...headers, "mcp-session-id": id },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    await beforeDeadline.text();
    expect(beforeDeadline.status).toBe(200);
    await time.advanceBy(10);
    // The successful request refreshed the activity epoch at the boundary.
    await time.advanceBy(5);
    const expired = await fetch(new URL("/mcp", server.url), {
      method: "POST",
      headers: { ...headers, "mcp-session-id": id },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    await expired.text();
    expect(expired.status).toBe(404);
    expect(await initializeLegacySession(server)).not.toBe(id);
  } finally {
    await server.close();
    for (const [key, value] of [
      ["AST_MCP_SESSION_TIMEOUT_MS", before.timeout],
      ["AST_MCP_SESSION_SWEEP_INTERVAL_MS", before.sweep],
    ] as const)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});

test("modern discovery creates request scoped servers", async () => {
  const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
  try {
    const response = await fetch(new URL("/mcp", server.url), {
      method: "POST",
      headers: {
        ...headers,
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "server/discover",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "server/discover",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "modern-http",
              version: "1",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain("result");
    expect(response.headers.get("mcp-session-id")).toBeNull();
  } finally {
    await server.close();
  }
});

test.each([200, 500])(
  "DELETE closes sessions when transport omits its close callback with status %i",
  async (status) => {
    const original = lifecycle.createServer;
    let closed = 0;
    const injected = spyOn(lifecycle, "createServer").mockImplementation(
      (...args) => {
        const server = original(...args);
        const connect = server.connect.bind(server);
        const close = server.close.bind(server);
        server.connect = async (transport, ...rest) => {
          const http =
            transport as import("@modelcontextprotocol/server").WebStandardStreamableHTTPServerTransport;
          const handle = http.handleRequest.bind(http);
          http.handleRequest = async (request, ...options) => {
            if (request.method !== "DELETE") return handle(request, ...options);
            if (status === 500) throw new Error("lost DELETE reply");
            return new Response(null, { status: 200 });
          };
          return connect(transport, ...rest);
        };
        server.close = async () => {
          closed++;
          await close();
        };
        return server;
      },
    );
    const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
    server.reload({
      error: (error: Error) => new Response(error.message, { status: 500 }),
    } as Parameters<typeof server.reload>[0]);
    try {
      const id = await initializeLegacySession(server);
      expect(await legacyRequest(server, "DELETE", id)).toBe(status);
      expect(closed).toBeGreaterThan(0);
      expect(await legacyRequest(server, "GET", id)).toBe(404);
    } finally {
      await server.close();
      injected.mockRestore();
    }
  },
);

test("closed HTTP servers reject accepted requests", async () => {
  const server = await startHttpServer({ host: "127.0.0.1", port: 0 });
  await server.close();
  expect(
    (await server.fetch(new Request(new URL("/mcp", server.url).href))).status,
  ).toBe(503);
});
