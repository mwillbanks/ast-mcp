import { describe, expect, test } from "bun:test";

import * as runtimeRelease from "../../src/runtime/release";
import { createMockTime, flushMicrotasks } from "../support/mock-time";

const exportedReleasePath = "../../templates/skills/ast-mcp/scripts/release.ts";
const exportedRelease = (await import(
  exportedReleasePath
)) as typeof runtimeRelease;

function registry(
  version: unknown,
  observe?: (url: unknown, init: unknown) => void,
) {
  return (async (url: unknown, init: unknown) => {
    observe?.(url, init);
    return Response.json({ version });
  }) as unknown as typeof fetch;
}

for (const [name, implementation] of [
  ["runtime", runtimeRelease],
  ["exported skill", exportedRelease],
] as const) {
  describe(name, () => {
    const { checkLatestVersion, compareVersions } = implementation;

    test("rejecting response headers cancels the body without waiting", async () => {
      createMockTime();
      let cancels = 0;
      const body = new ReadableStream({
        cancel() {
          cancels++;
          return new Promise<void>(() => {});
        },
      });
      const result = await checkLatestVersion("1.0.0", {
        fetch: (async () =>
          new Response(body, {
            headers: { "content-length": "16385" },
          })) as unknown as typeof fetch,
      });
      expect(result.reason).toBe("invalid_registry_response");
      expect(cancels).toBe(1);
    });

    test("registry response accepts exactly 16 KiB without a length header", async () => {
      createMockTime();
      const check = (size: number) =>
        checkLatestVersion("1.0.0", {
          fetch: (async () =>
            new Response(
              '{"version":"1.0.0"}'.padEnd(size),
            )) as unknown as typeof fetch,
        });
      expect((await check(16_384)).status).toBe("current");
      expect((await check(16_385)).reason).toBe("invalid_registry_response");
    });

    test("report validation enforces complete discriminated release outcomes", async () => {
      const base = {
        checkedAt: "2026-01-01T00:00:00.000Z",
        runningVersion: "1.2.3",
        latestVersion: "1.2.4",
        status: "outdated",
        comparison: "older",
      };
      for (const running of [
        "1.2.3",
        "1.2.4",
        "1.2.5",
        "1.2.4-rc.1",
        "unknown",
      ])
        expect(
          implementation.isLatestVersionCheck(
            await checkLatestVersion(running, { fetch: registry("1.2.4") }),
          ),
        ).toBeTrue();
      for (const reason of [
        "timeout",
        "registry_unavailable",
        "invalid_registry_response",
      ])
        expect(
          implementation.isLatestVersionCheck({
            ...base,
            status: "unavailable",
            latestVersion: null,
            comparison: undefined,
            reason,
          }),
        ).toBeTrue();
      for (const value of [
        null,
        [],
        "",
        {},
        { ...base, checkedAt: 1 },
        { ...base, checkedAt: "invalid" },
        { ...base, runningVersion: 1 },
        { ...base, runningVersion: "invalid" },
        { ...base, latestVersion: undefined },
        { ...base, latestVersion: "invalid" },
        { ...base, latestVersion: "1.2.4-beta" },
        { ...base, reason: "timeout" },
        { ...base, status: "current" },
        { ...base, comparison: "newer" },
        {
          ...base,
          status: "unavailable",
          latestVersion: null,
          reason: "timeout",
        },
        {
          ...base,
          status: "unavailable",
          comparison: undefined,
          reason: "timeout",
        },
        {
          ...base,
          status: "unavailable",
          latestVersion: null,
          comparison: undefined,
        },
        {
          ...base,
          status: "unavailable",
          latestVersion: null,
          comparison: undefined,
          reason: "invented",
        },
        {
          ...base,
          status: "unavailable",
          comparison: undefined,
          reason: "invalid_running_version",
        },
        {
          ...base,
          status: "unavailable",
          runningVersion: "invalid",
          latestVersion: null,
          comparison: undefined,
          reason: "invalid_running_version",
        },
        {
          ...base,
          status: "unavailable",
          runningVersion: "invalid",
          latestVersion: "1.2.4-beta",
          comparison: undefined,
          reason: "invalid_running_version",
        },
      ])
        expect(implementation.isLatestVersionCheck(value)).toBeFalse();
    });

    test("release checks compare semantic versions and always fetch fresh public metadata", async () => {
      let calls = 0;
      const fetch = registry("0.6.6", (url, init) => {
        calls++;
        expect(url).toBe(
          "https://registry.npmjs.org/@mwillbanks%2Fast-mcp/latest",
        );
        expect(init).toMatchObject({
          credentials: "omit",
          redirect: "error",
          headers: { accept: "application/json" },
        });
        expect(JSON.stringify(init)).not.toContain("authorization");
      });
      for (const [running, status, comparison] of [
        ["0.6.5", "outdated", "older"],
        ["0.6.6", "current", "equal"],
        ["0.7.0", "newer", "newer"],
        ["0.7.0-dev.1", "prerelease", "newer"],
        ["0.6.6-rc.1", "prerelease", "older"],
        ["0.6.6+local", "current", "equal"],
      ]) {
        expect(await checkLatestVersion(running!, { fetch })).toMatchObject({
          runningVersion: running,
          latestVersion: "0.6.6",
          status,
          comparison,
        });
      }
      expect(calls).toBe(6);
      expect(compareVersions("1.0.0-rc.2", "1.0.0-rc.10")).toBe(-1);
      expect(compareVersions("1.0.0-1", "1.0.0-alpha")).toBe(-1);
      expect(compareVersions("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
      expect(compareVersions("01.0.0", "1.0.0")).toBeUndefined();
      expect(compareVersions("1.0.0-01", "1.0.0")).toBeUndefined();
    });

    test("release checks bound network stalls and redact errors", async () => {
      const time = createMockTime();
      const pending = checkLatestVersion("0.6.6", {
        timeoutMs: 10,
        fetch: (() => new Promise(() => {})) as unknown as typeof fetch,
      });
      await time.advanceBy(10);
      const result = await pending;
      expect(result).toMatchObject({
        status: "unavailable",
        reason: "timeout",
      });
      const failed = await checkLatestVersion("0.6.6", {
        fetch: (async () => {
          throw new Error("/private/repository token=secret");
        }) as unknown as typeof fetch,
      });
      expect(failed.reason).toBe("registry_unavailable");
      expect(JSON.stringify(failed)).not.toContain("secret");
    });

    test("release checks bound bodies and reject malformed versions without claiming currency", async () => {
      for (const response of [
        new Response("not json"),
        Response.json({ version: "1.0" }),
        Response.json({ version: "1.0.0-rc.1" }),
        Response.json({ version: "1.0.0-01" }),
        new Response("x".repeat(16_385)),
        new Response("{}", { status: 503 }),
        new Response("{}", { headers: { "content-length": "999999999" } }),
      ]) {
        expect(
          await checkLatestVersion("0.6.6", {
            fetch: (async () => response) as unknown as typeof fetch,
          }),
        ).toMatchObject({ status: "unavailable", latestVersion: null });
      }
      expect(
        await checkLatestVersion("unknown", {
          fetch: registry("0.6.6"),
        }),
      ).toMatchObject({
        status: "unavailable",
        latestVersion: "0.6.6",
        reason: "invalid_running_version",
      });
    });

    test("release body streaming shares the same deadline", async () => {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"version":'));
        },
        cancel() {
          cancelled = true;
        },
      });
      const result = await checkLatestVersion("0.6.6", {
        timeoutMs: 10,
        fetch: (async () => new Response(body)) as unknown as typeof fetch,
      });
      expect(result.reason).toBe("timeout");
      await Promise.resolve();
      expect(cancelled).toBeTrue();
      expect(body.locked).toBeFalse();
    });

    test("semantic prerelease ordering handles equal identifiers and both comparison directions", () => {
      for (const [first, second, expected] of [
        ["1.0.0-alpha", "1.0.0-beta", -1],
        ["1.0.0-beta", "1.0.0-alpha", 1],
        ["1.0.0-rc.10", "1.0.0-rc.2", 1],
        ["1.0.0-alpha.1", "1.0.0-alpha", 1],
        ["1.0.0-alpha", "1.0.0-1", 1],
        ["1.0.0-alpha.1", "1.0.0-alpha.1", 0],
        ["1.0.0", "1.0.0-rc.1", 1],
      ] as const)
        expect(compareVersions(first, second)).toBe(expected);
      expect(
        compareVersions("1.0.0-" + "a".repeat(129), "1.0.0"),
      ).toBeUndefined();
    });

    test("stream cancellation failures preserve timeout and invalid-body outcomes", async () => {
      const time = createMockTime();
      for (const oversized of [false, true]) {
        let cancelled = 0;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(oversized ? 16_385 : 1));
          },
          cancel() {
            cancelled++;
            return Promise.reject(new Error("private cancellation detail"));
          },
        });
        const pending = checkLatestVersion("0.6.6", {
          timeoutMs: 10,
          fetch: (async () => new Response(body)) as unknown as typeof fetch,
        });
        await time.advanceBy(10);
        const result = await pending;
        expect(result.reason).toBe(
          oversized ? "invalid_registry_response" : "timeout",
        );
        await Promise.resolve();
        expect(cancelled).toBe(1);
        expect(body.locked).toBeFalse();
        expect(JSON.stringify(result)).not.toContain("private cancellation");
      }
    });

    test("late registry responses are cancelled after the public deadline", async () => {
      const time = createMockTime();
      let resolveResponse!: (response: Response) => void;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      });
      const pending = checkLatestVersion("0.6.6", {
        timeoutMs: 10,
        fetch: (() =>
          new Promise<Response>((resolve) => {
            resolveResponse = resolve;
          })) as unknown as typeof fetch,
      });
      await time.advanceBy(10);
      const result = await pending;
      expect(result.reason).toBe("timeout");
      resolveResponse(new Response(body));
      await flushMicrotasks();
      expect(cancelled).toBeTrue();
      expect(body.locked).toBeFalse();
    });

    test("missing registry bodies and non-string version fields never verify currency", async () => {
      for (const response of [
        new Response(null),
        Response.json({ version: null }),
        Response.json({ version: 10606 }),
      ]) {
        const result = await checkLatestVersion("0.6.6", {
          fetch: (async () => response) as unknown as typeof fetch,
        });
        expect(result).toMatchObject({
          status: "unavailable",
          latestVersion: null,
          reason: "invalid_registry_response",
        });
      }
    });
  });
}
