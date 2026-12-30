import { beforeEach, expect, spyOn, test } from "bun:test";

import { createMockTime, type MockTime } from "../support/mock-time";
let time: MockTime;
beforeEach(() => {
  time = createMockTime();
});
import os from "node:os";

import { createServicePlan, waitForService } from "../../src/installer/service";

test("rejects unsupported service platforms before executing commands", () => {
  expect(() =>
    createServicePlan({
      cliEntry: process.execPath,
      endpoint: {
        host: "127.0.0.1",
        port: 3768,
        url: "http://127.0.0.1:3768/mcp",
      },
      home: os.tmpdir(),
      root: os.tmpdir(),
      platform: "freebsd",
      scope: "local",
    }),
  ).toThrow("not supported on freebsd");
});

const url = "http://localhost:3768/mcp";
const initialized = {
  jsonrpc: "2.0",
  id: 1,
  result: {
    capabilities: {},
    protocolVersion: "2025-06-18",
    serverInfo: { name: "ast-mcp", version: "1" },
  },
};

test.each([
  new Response(null, { status: 204 }),
  new Response("missing", { status: 404 }),
  Response.json({ ...initialized, id: 2 }),
  Response.json({ ...initialized, result: { protocolVersion: "2025-06-18" } }),
  Response.json({
    ...initialized,
    result: { ...initialized.result, protocolVersion: "invalid" },
  }),
])(
  "rejects non-MCP readiness and bounds retries by a deadline",
  async (response) => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(response);
    try {
      const failed = expect(waitForService(url, 100)).rejects.toThrow(
        "did not become ready",
      );
      await time.advanceBy(100);
      await failed;
      expect(time.pending()).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }
  },
);

test("cancels failed probes and closes the negotiated session", async () => {
  let cancelled = false;
  const fetchSpy = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { status: 400 },
      ),
    )
    .mockResolvedValueOnce(
      new Response(`event: message\ndata: ${JSON.stringify(initialized)}\n\n`, {
        headers: {
          "content-type": "text/event-stream",
          "mcp-session-id": "session",
        },
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  try {
    const ready = waitForService(url, 1000);
    await time.advanceBy(100);
    await ready;
    expect(cancelled).toBeTrue();
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(fetchSpy.mock.calls[1]?.[1]?.method).toBe("POST");
    const last = fetchSpy.mock.calls[2]?.[1];
    expect(last?.method).toBe("DELETE");
    expect(new Headers(last?.headers).get("mcp-session-id")).toBe("session");
    expect(time.pending()).toBe(0);
  } finally {
    fetchSpy.mockRestore();
  }
});

test.each([true, false])(
  "a stalled session body gets bounded cleanup before the startup deadline, external abort: %s",
  async (abort) => {
    const controller = new AbortController();
    let cancelled = false;
    const cleanup = Promise.withResolvers<Response>();
    const fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          {
            headers: {
              "content-type": "application/json",
              "mcp-session-id": "stalled",
            },
          },
        ),
      )
      .mockReturnValueOnce(cleanup.promise);
    try {
      const failed = expect(
        waitForService(url, 1000, controller.signal),
      ).rejects.toThrow(abort ? "stop" : "did not become ready");
      await time.advanceBy(10);
      if (abort) controller.abort(new Error("stop"));
      await time.advanceBy(989);
      const cleanupSignal = fetchSpy.mock.calls[1]?.[1]?.signal;
      const started = cleanupSignal?.aborted === false;
      cleanupSignal?.addEventListener("abort", () => cleanup.reject(), {
        once: true,
      });
      await time.advanceBy(1);
      await failed;
      expect(cancelled).toBeTrue();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const last = fetchSpy.mock.calls[1]?.[1];
      expect(last?.method).toBe("DELETE");
      expect(new Headers(last?.headers).get("mcp-session-id")).toBe("stalled");
      expect(started).toBeTrue();
      expect(cleanupSignal?.aborted).toBeTrue();
      expect(time.pending()).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }
  },
);

test("aborts a stalled body and does not retry after shutdown", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
      { headers: { "content-type": "application/json" } },
    ),
  );
  try {
    const failed = expect(
      waitForService(url, 1000, controller.signal),
    ).rejects.toThrow("stop");
    await time.advanceBy(0);
    controller.abort(new Error("stop"));
    await failed;
    expect(cancelled).toBeTrue();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(time.pending()).toBe(0);
  } finally {
    fetchSpy.mockRestore();
  }
});
