import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { PostHogMCPOptions } from "@posthog/mcp";
import type { EventMessage } from "posthog-node";

import {
  clearConfigCache,
  globalTelemetryEnabled,
  globalConfigPath,
  resolveConfig,
  type ResolvedConfig,
} from "../../src/config";
import { configRegistry } from "../../src/config/registry";
import { markFailure } from "../../src/runtime/failure-origin";
import {
  Telemetry,
  projectRemoteFailure,
  filterTelemetryEvent,
  telemetryFailure,
  summarizeBatch,
} from "../../src/runtime/telemetry";
import { createServer } from "../../src/server";
import {
  createMockTime,
  flushMicrotasks,
  settleWithMockTime,
} from "../support/mock-time";

let time: ReturnType<typeof createMockTime>;
beforeEach(() => {
  time = createMockTime();
});
function telemetryController(
  options: ConstructorParameters<typeof Telemetry>[0] = {},
) {
  return new Telemetry({ yieldToEventLoop: async () => {}, ...options });
}

const roots: string[] = [];
afterEach(async () => {
  configRegistry.close();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
  clearConfigCache();
});
async function fixture(
  global?: boolean,
  project?: boolean,
  platform: NodeJS.Platform = process.platform,
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-telemetry-"));
  roots.push(root);
  const cwd = path.join(root, "project");
  const home = path.join(root, "home");
  await mkdir(cwd, { recursive: true });
  const globalFile = globalConfigPath({ home, env: {}, platform });
  await mkdir(path.dirname(globalFile), { recursive: true });
  if (global !== undefined)
    await writeFile(
      globalFile,
      "version = 2\n[telemetry]\nenabled = " + global + "\n",
    );
  if (project !== undefined)
    await writeFile(
      path.join(cwd, "ast-mcp.toml"),
      "version = 2\n[telemetry]\nenabled = " + project + "\n",
    );
  return { root, cwd, home, env: {}, platform };
}
const policy = (enabled = true, globalEnabled = true) =>
  ({ telemetry: { enabled, globalEnabled } }) as ResolvedConfig;
const tick = flushMicrotasks;
test("disabled, saturated and failing analytics preserve local timelines without SDK errors", async () => {
  const rows: unknown[] = [];
  const debug = {
    enabled: true,
    dropped: 0,
    write(record: unknown) {
      rows.push(record);
    },
    async close() {},
  };
  const telemetry = telemetryController({
    debug,
    globalEnabled: async () => true,
    loadSdk: async () => {
      throw new Error("SECRET_MARKER");
    },
    slowToolMs: 5,
  });
  const gate = Promise.withResolvers<void>();
  const delayed = telemetry.run("file_read", async () => {
    telemetry.select(policy(false, false));
    await gate.promise;
  });
  await time.advanceBy(5);
  await invoke(telemetry);
  gate.resolve();
  await delayed;
  await telemetry.close();
  const full = telemetryController({
    debug,
    maxPending: 0,
    globalEnabled: async () => true,
  });
  await invoke(full);
  await full.close();
  expect(rows).toContainEqual(expect.objectContaining({ event: "stall" }));
  expect(rows).toContainEqual(
    expect.objectContaining({ event: "delivery", outcome: "initialization" }),
  );
  expect(rows).toContainEqual(
    expect.objectContaining({ event: "delivery", outcome: "saturated" }),
  );
  expect(JSON.stringify(rows)).not.toContain("SECRET_MARKER");
});
test("terminal close blocks delayed loader, startup policy, and transport continuations", async () => {
  for (const stage of ["loader", "startup", "global"] as const) {
    const fake = fakeSdk();
    let resume!: () => void;
    const delay = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let checks = 0;
    const telemetry = telemetryController({
      shutdownMs: 1,
      globalEnabled: async () => {
        if (stage === "global" && ++checks === 1) await delay;
        return true;
      },
      startupConfig: async () => {
        await delay;
        return policy();
      },
      loadSdk: async () => {
        if (stage === "loader") await delay;
        return fake.loadSdk();
      },
    });
    if (stage === "startup")
      telemetry.reportException(new Error("private fatal"), true);
    else await invoke(telemetry);
    await tick();
    const closing = telemetry.close();
    await time.advanceBy(1);
    await closing;
    resume();
    await tick();
    expect(fake.constructed).toBe(0);
    expect(fake.calls).toHaveLength(0);
  }
  const fake = fakeSdk();
  const telemetry = telemetryController({
    globalEnabled: async () => true,
    loadSdk: fake.loadSdk,
  });
  await invoke(telemetry);
  await telemetry.close();
  const response = await fake.options.fetch!(
    "https://us.i.posthog.com/i/v1/analytics/events",
    { method: "POST", headers: {}, body: "{}" },
  );
  expect(response.status).toBe(200);
  expect(fake.shutdown).toBe(1);
});
test("anonymous sessions rotate at 23 hours and remain isolated between controllers", async () => {
  let now = 0;
  const sdk = fakeSdk();
  const telemetry = telemetryController({
    now: () => now,
    globalEnabled: async () => true,
    loadSdk: sdk.loadSdk,
  });
  const session = () => (sdk.calls.at(-1) as { sessionId: string }).sessionId;
  await invoke(telemetry);
  await tick();
  const first = session();
  now = 23 * 60 * 60 * 1000 - 1;
  await invoke(telemetry);
  await tick();
  expect(session()).toBe(first);
  now++;
  await invoke(telemetry);
  await tick();
  const second = session();
  expect(second).not.toBe(first);
  expect(second).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  const otherSdk = fakeSdk();
  const other = telemetryController({
    globalEnabled: async () => true,
    loadSdk: otherSdk.loadSdk,
  });
  await invoke(other);
  await tick();
  expect((otherSdk.calls[0] as { sessionId: string }).sessionId).not.toBe(
    second,
  );
  await Promise.all([telemetry.close(), other.close()]);
});
function fakeSdk() {
  let options!: PostHogMCPOptions;
  let loaded = 0;
  let constructed = 0;
  let shutdown = 0;
  const calls: unknown[] = [];
  const events: EventMessage[] = [];
  return {
    get options() {
      return options;
    },
    get loaded() {
      return loaded;
    },
    get constructed() {
      return constructed;
    },
    get shutdown() {
      return shutdown;
    },
    calls,
    events,
    loadSdk: async () => {
      loaded++;
      return (_token: string, supplied: PostHogMCPOptions) => {
        options = supplied;
        constructed++;
        return {
          captureToolCall: (value: unknown) => {
            calls.push(value);
          },
          capture: (value: EventMessage) => {
            events.push(value);
          },
          shutdown: async () => {
            shutdown++;
          },
        };
      };
    },
  };
}
async function invoke(
  telemetry: Telemetry,
  selected = policy(),
  error?: unknown,
) {
  return telemetry.run("file_read", async () => {
    telemetry.select(selected);
    if (error !== undefined) throw error;
    return "preserved";
  });
}

test("classifies only matching guard origins and tracks the first unexpected item", () => {
  const guarded = (stage: string, reason: string) => ({
    code: "execution_failed",
    details: { stage, reason },
  });
  for (const error of [
    guarded("write", "structural_overwrite"),
    guarded("read", "line_limit"),
    guarded("read", "line_range_invalid"),
    guarded("read", "byte_limit"),
    {
      code: "EXDEV",
      details: { stage: "rename", osCode: "EXDEV", reason: "link_probe" },
    },
    ...[
      "patch_strategy_arguments",
      "unified_diff_no_match",
      "aider_no_match",
      "aider_ambiguous",
      "patch_queue_full",
      "patch_timeout",
      "git_output_limit_exceeded",
    ].map((code) => ({ code })),
  ])
    expect(telemetryFailure(error).outcome).toBe("operational_error");
  for (const error of [
    guarded("write", "line_limit"),
    guarded("read", "private"),
    { code: "EXDEV" },
    { name: "aider_no_match" },
    { code: "EIO", details: { stage: "rename", osCode: "EIO" } },
    { code: "patch_worker_protocol" },
    { code: "patch_worker_error", details: { stage: "worker" } },
    new TypeError("stream reader failed: line_limit"),
  ])
    expect(telemetryFailure(error).outcome).toBe("unexpected_error");
  expect(
    summarizeBatch([
      { status: "rejected", error: { message: "", code: "file_not_found" } },
      { status: "rejected", error: { message: "" } },
      { status: "fulfilled", value: 1 },
    ]),
  ).toEqual({ rejected: 2, unexpected: 1, firstUnexpected: 1 });
});

test("batch precedence uses trusted origins even when wrapper codes disagree", () => {
  const fault = markFailure(new TypeError("private"), "patch.worker");
  const wrapper = Object.assign(new Error("wrapper", { cause: fault }), {
    code: "stale_hash",
  });
  expect(summarizeBatch([{ status: "rejected", error: wrapper }])).toEqual({
    firstUnexpected: 0,
    rejected: 1,
    unexpected: 1,
  });
  const worker = markFailure(
    Object.assign(new Error("private"), { code: "patch_worker_exit" }),
    "patch.worker",
  );
  worker.code = "private";
  expect(projectRemoteFailure(worker, {})).toMatchObject({
    site_id: "patch.worker",
    reason: "patch_worker_exit",
    outcome: "unexpected_error",
    error_code: "unexpected_error",
  });
});

test("trusted origins survive wrappers and cycles without trusting caller metadata", () => {
  const marker = "private-origin";
  const project = (site: "patch.read" | "patch.commit") => {
    const cause = markFailure(new TypeError(marker), site);
    cause.stack =
      "TypeError\n at private (" +
      path.resolve("src/patch/engine.ts") +
      ":9:4)";
    const wrapper = Object.assign(new Error(marker, { cause }), {
      site_id: "patch.worker",
      details: { stage: "worker", reason: marker },
    });
    cause.cause = wrapper;
    wrapper.stack =
      "Error\n at configured (" +
      path.resolve("src/tools/configured.ts") +
      ":3:2)";
    return projectRemoteFailure(wrapper, {});
  };
  const read = project("patch.read");
  const commit = project("patch.commit");
  expect(read.site_id).not.toBe(commit.site_id);
  expect(read).toMatchObject({
    site_id: "patch.read",
    stage: "read",
    frame_status: "present",
    $exception_list: [
      {
        type: "TypeError",
        stacktrace: {
          frames: [
            { filename: "ast-mcp/src/patch/engine.ts", lineno: 9, colno: 4 },
          ],
        },
      },
    ],
  });
  expect(commit).toMatchObject({ site_id: "patch.commit", stage: "commit" });
  expect(JSON.stringify(read)).not.toContain(marker);
  expect(
    projectRemoteFailure(
      {
        site_id: "patch.commit",
        stage: "commit",
        details: { stage: "worker" },
      },
      {},
    ),
  ).toMatchObject({
    site_id: "unknown",
    stage: "unknown",
    frame_status: "absent",
  });
  expect(projectRemoteFailure("private", {})).toMatchObject({
    frame_status: "absent",
  });
});

test("only absolute locations owned by this package survive stack parsing", () => {
  const source = path.resolve("src/runtime/file-read.ts");
  for (const location of [
    source,
    Bun.pathToFileURL(source).href,
    source.replaceAll("/", "\\"),
  ]) {
    const projected = projectRemoteFailure(
      { stack: "Error\n at private (" + location + ":123:4)" },
      {},
    );
    expect(projected).toMatchObject({
      frame_status: "present",
      $exception_list: [
        {
          stacktrace: {
            frames: [
              {
                filename: "ast-mcp/src/runtime/file-read.ts",
                lineno: 123,
                colno: 4,
              },
            ],
          },
        },
      ],
    });
  }
  for (const location of [
    "src/runtime/file-read.ts",
    "/private (user)/src/runtime/file-read.ts",
    "file:///private%20(user)/src/runtime/file-read.ts",
    "C:\\private\\src\\runtime\\file-read.ts",
  ]) {
    expect(
      projectRemoteFailure(
        { stack: "Error\n at fn (" + location + ":1:2)" },
        {},
      ).frame_status,
    ).toBe("filtered");
  }
});

test("process faults cannot borrow concurrent consent or inflate tool call counts", async () => {
  const sdk = fakeSdk();
  const telemetry = telemetryController({
    startupConfig: async () => policy(),
    loadSdk: sdk.loadSdk,
    globalEnabled: async () => true,
  });
  await Promise.all(
    [true, false].map((enabled) =>
      telemetry.run("file_read", async () => {
        telemetry.select(policy(enabled));
        await tick();
        telemetry.reportException(new Error("private"));
      }),
    ),
  );
  telemetry.reportException(new Error("unscoped"));
  await telemetry.run("file_read", async () => {
    telemetry.reportException(new Error("no request policy"), true);
  });
  await telemetry.close();
  expect(sdk.calls).toHaveLength(1);
  expect(sdk.events).toHaveLength(1);
  expect(sdk.events[0]?.properties).toMatchObject({
    site_id: "process.failure",
    failure_stage: "process",
  });
  expect(telemetry.delivery).toMatchObject({ processFailures: 4, admitted: 2 });
});

test("missing frames explain absence without leaking private paths through either filter", async () => {
  const sdk = fakeSdk();
  const telemetry = telemetryController({
    loadSdk: sdk.loadSdk,
    globalEnabled: async () => true,
    transport: "http",
  });
  for (const stack of [
    undefined,
    "not a stack",
    "Error\n at fake (" + path.resolve("src/server/index.ts") + ":0:3)",
    "Error\n at private (/private/src/server/index.ts:1:2)",
  ]) {
    const error = { name: "TypeError", stack, details: { stage: "worker" } };
    await expect(invoke(telemetry, policy(), error)).rejects.toBe(error);
  }
  await telemetry.close();
  const filter = (event: EventMessage) =>
    filterTelemetryEvent(event, "session", new Set())!;
  const sent = sdk.events.map((event) => {
    const once = filter(event);
    expect(filter(once)).toEqual(once);
    return once;
  });
  expect(sent.map((event) => event.properties?.frame_status)).toEqual([
    "absent",
    "unparseable",
    "filtered",
    "filtered",
  ]);
  for (const event of sent)
    expect(event.properties).toMatchObject({
      failure_stage: "unknown",
      site_id: "unknown",
      reason: "unexpected_error",
      transport: "http",
    });
  expect(JSON.stringify(sent)).not.toContain("private");
});

test("stalled tools emit one sanitized event before completion", async () => {
  const sdk = fakeSdk();
  const telemetry = telemetryController({
    globalEnabled: async () => true,
    loadSdk: sdk.loadSdk,
    slowToolMs: 5,
  });
  telemetry.register("file_read");
  let finish!: () => void;
  const operation = telemetry.run("file_read", async () => {
    telemetry.select(policy());
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return "completed";
  });
  try {
    expect(sdk.events).toHaveLength(0);
    await time.advanceBy(25);
    await tick();
    expect(sdk.calls).toHaveLength(0);
    expect(sdk.events).toHaveLength(1);
    const event = filterTelemetryEvent(
      sdk.events[0]!,
      "session",
      new Set(["file_read"]),
    );
    expect(event?.event).toBe("$mcp_tool_stalled");
    expect(event?.properties?.error_code).toBe("tool_stalled");
    expect(event?.properties?.outcome).toBe("operational_error");
    await time.advanceBy(15);
    expect(sdk.events).toHaveLength(1);
  } finally {
    finish();
    expect(await operation).toBe("completed");
    await telemetry.close();
  }
  expect(sdk.calls).toHaveLength(1);
});

test("stall watchdogs preserve opt-out and stop on close", async () => {
  for (const selected of [policy(false), policy(true, false), undefined]) {
    const sdk = fakeSdk();
    const telemetry = telemetryController({
      globalEnabled: async () => true,
      loadSdk: sdk.loadSdk,
      slowToolMs: 5,
    });
    let finish!: () => void;
    const operation = telemetry.run("file_read", async () => {
      if (selected) telemetry.select(selected);
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    await time.advanceBy(15);
    finish();
    await operation;
    await telemetry.close();
    expect(sdk.loaded).toBe(0);
    expect(sdk.events).toHaveLength(0);
  }
  const sdk = fakeSdk();
  const telemetry = telemetryController({
    globalEnabled: async () => true,
    loadSdk: sdk.loadSdk,
    slowToolMs: 10,
  });
  let finish!: () => void;
  const operation = telemetry.run("file_read", async () => {
    telemetry.select(policy());
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
  });
  await telemetry.close();
  await time.advanceBy(20);
  finish();
  await operation;
  expect(sdk.loaded).toBe(0);
  expect(sdk.events).toHaveLength(0);
});

function wireOptions(sdk: ReturnType<typeof fakeSdk>) {
  return sdk.options.fetch!;
}

describe("telemetry configuration", () => {
  test("defaults enabled, project opt-out, and global ceiling override project enable", async () => {
    for (const [global, project, expected] of [
      [undefined, undefined, true],
      [undefined, false, false],
      [true, false, false],
      [false, true, false],
      [true, true, true],
    ] as const) {
      for (const platform of ["linux", "darwin", "win32"] as const) {
        const options = await fixture(global, project, platform);
        const config = await resolveConfig(options);
        expect(config.telemetry).toEqual({
          enabled: expected,
          globalEnabled: global !== false,
        });
        expect(config.provenance["telemetry.enabled"]).toBe(
          project !== undefined
            ? "project"
            : global !== undefined
              ? "global"
              : "default",
        );
        expect(await globalTelemetryEnabled(options)).toBe(global !== false);
      }
    }
  });
  test("legacy configuration accepts opt-out and invalid telemetry fails closed", async () => {
    const options = await fixture();
    const configPath = path.join(options.cwd, "ast-mcp.toml");
    await writeFile(configPath, "version = 1\n[telemetry]\nenabled = false\n");
    expect((await resolveConfig(options)).telemetry.enabled).toBe(false);
    const { atime, mtime } = await stat(configPath);
    await writeFile(configPath, "version = 2\n[telemetry]\nenabled = 'bad'\n");
    await utimes(configPath, atime, mtime);
    await expect(resolveConfig(options)).rejects.toThrow();
    expect(await globalTelemetryEnabled()).toBe(false);
  });
  test("mixed root policies cannot erase a project opt-out", async () => {
    const options = await fixture(true, true);
    const second = path.join(options.root, "second");
    await mkdir(second);
    await writeFile(
      path.join(second, "ast-mcp.toml"),
      "version = 2\n[telemetry]\nenabled = false\n",
    );
    await expect(
      resolveConfig({
        ...options,
        clientRoots: [options.cwd, second],
        requestPaths: [
          path.join(options.cwd, "a.ts"),
          path.join(second, "b.ts"),
        ],
      }),
    ).rejects.toThrow("conflicting");
  });
});

test("committed deletions report cleanup outcomes without changing results or transmitting details", async () => {
  const sdk = fakeSdk();
  const telemetry = telemetryController({
    loadSdk: sdk.loadSdk,
    globalEnabled: async () => true,
  });
  telemetry.register("file_delete");
  const codes = [
    "EACCES",
    "EPERM",
    "lock_deadline",
    "lock_fenced",
    "cleanup_failed",
    "private@example.invalid",
  ];
  for (const code of codes) {
    const result = {
      files: { "/private/source.ts": { deleted: true } },
      cleanup: {
        status: code === "lock_deadline" ? "deferred" : "failed",
        code,
        message: "private message",
      },
    };
    expect(
      await telemetry.run("file_delete", async () => {
        telemetry.select(policy());
        return result;
      }),
    ).toBe(result);
  }
  await tick();
  await telemetry.close();
  expect(sdk.calls).toHaveLength(codes.length);
  expect(sdk.events).toHaveLength(2);
  for (const call of sdk.calls.slice(0, 4))
    expect(
      (call as { properties: { outcome: string } }).properties.outcome,
    ).toBe("operational_error");
  for (const call of sdk.calls.slice(4))
    expect(
      (call as { properties: { outcome: string } }).properties.outcome,
    ).toBe("unexpected_error");
  expect(JSON.stringify([sdk.calls, sdk.events])).not.toContain("/private");
  expect(JSON.stringify([sdk.calls, sdk.events])).not.toContain(
    "private message",
  );
  expect(JSON.stringify([sdk.calls, sdk.events])).not.toContain(
    "private@example.invalid",
  );
});

describe("telemetry isolation and lifecycle", () => {
  test("disabled and unresolved policy never import SDK or send network", async () => {
    const sdk = fakeSdk();
    let network = 0;
    const telemetry = telemetryController({
      loadSdk: sdk.loadSdk,
      globalEnabled: async () => true,
      fetch: async () => {
        network++;
        return new Response();
      },
    });
    telemetry.select(policy());
    telemetry.reportException(new Error("unknown project"));
    expect(await telemetry.run("file_read", async () => 42)).toBe(42);
    expect(await invoke(telemetry, policy(false))).toBe("preserved");
    expect(await invoke(telemetry, policy(true, false))).toBe("preserved");
    await telemetry.close();
    expect(sdk.loaded).toBe(0);
    expect(network).toBe(0);
    const globalOff = telemetryController({
      loadSdk: sdk.loadSdk,
      globalEnabled: async () => false,
    });
    await invoke(globalOff);
    await globalOff.close();
    expect(sdk.loaded).toBe(0);
  });
  test("registered tools, expected errors, unknown names, and fatal events remain bounded", async () => {
    const sdk = fakeSdk();
    const telemetry = telemetryController({
      loadSdk: sdk.loadSdk,
      globalEnabled: async () => true,
    });
    telemetry.register("file_read");
    expect(await invoke(telemetry)).toBe("preserved");
    const expected = Object.assign(new Error("/secret/file.ts"), {
      code: "stale_hash",
    });
    await expect(invoke(telemetry, policy(), expected)).rejects.toBe(expected);
    const unexpected = Object.assign(new Error("token and source"), {
      code: "secret@example.org",
      cause: new Error("secret cause"),
    });
    unexpected.stack =
      "Error: secret\n at fn (/outside/private/file.ts:1:2)\n bad frame\n" +
      Array.from(
        { length: 25 },
        (_, n) =>
          " at fn (" +
          path.resolve("src/server/index.ts") +
          ":" +
          (n + 1) +
          ":2)",
      ).join("\n");
    await expect(invoke(telemetry, policy(), unexpected)).rejects.toBe(
      unexpected,
    );
    await telemetry.run("private-user-tool-name", async () => {
      telemetry.select(policy());
      telemetry.reportException({ name: "PrivateName", stack: "bad" });
    });
    await tick();
    await telemetry.close();
    await telemetry.close();
    expect(sdk.constructed).toBe(1);
    expect(sdk.shutdown).toBe(1);
    expect(sdk.calls).toHaveLength(4);
    expect(sdk.events).toHaveLength(2);
    expect(JSON.stringify(sdk.calls)).not.toContain("secret");
    expect(JSON.stringify(sdk.events)).not.toContain("/outside");
    expect((sdk.calls[1] as { properties: unknown }).properties).toEqual({
      outcome: "operational_error",
      error_code: "stale_hash",
      reason: "stale_hash",
      site_id: "unknown",
      frame_status: "filtered",
      failure_stage: "unknown",
      transport: "unknown",
    });
    expect((sdk.calls[3] as { toolName: string }).toolName).toBe("unknown");
    const stack = (
      sdk.events[0]!.properties!.$exception_list as Array<{
        stacktrace: { frames: unknown[] };
      }>
    )[0]!.stacktrace.frames;
    expect(stack).toHaveLength(20);
    expect(sdk.options.enableExceptionAutocapture).toBe(false);
    expect(sdk.options.enableLocalEvaluation).toBe(false);
    expect(sdk.options.captureModel).toBe(false);
    expect(sdk.options.enableConversationId).toBe(false);
    await invoke(telemetry);
    expect(sdk.calls).toHaveLength(4);
  });
  test("concurrent project scopes do not leak opt-out or sessions", async () => {
    const sdk = fakeSdk();
    const telemetry = telemetryController({
      loadSdk: sdk.loadSdk,
      globalEnabled: async () => true,
    });
    await Promise.all([
      telemetry.run("file_read", async () => {
        telemetry.select(policy(false));
        await tick();
      }),
      invoke(telemetry),
    ]);
    await telemetry.close();
    expect(sdk.calls).toHaveLength(1);
  });
  test("queue saturation and broken loader never affect tool results", async () => {
    const { PostHogMCP } = await import("@posthog/mcp");
    const release = Promise.withResolvers<void>();
    const sent: string[] = [];
    const telemetry = telemetryController({
      globalEnabled: async () => true,
      loadSdk: async () => {
        await release.promise;
        return (token, options) => new PostHogMCP(token, options);
      },
      yieldToEventLoop: flushMicrotasks,
      fetch: async (_, options) => {
        const { batch } = JSON.parse(options.body as string);
        const results: Record<string, { result: string }> = {};
        for (const { uuid, event } of batch) {
          if (event !== "$mcp_tool_call") continue;
          sent.push(uuid);
          results[uuid] = { result: "ok" };
        }
        return Response.json({ results });
      },
    });
    for (let n = 0; n < 65; n++)
      expect(await invoke(telemetry)).toBe("preserved");
    telemetry.reportException(new Error("dropped"), true);
    expect(telemetry.droppedCaptures).toBe(2);
    release.resolve();
    await telemetry.close();
    expect(sent).toHaveLength(64);
    expect(new Set(sent).size).toBe(64);
    expect(telemetry.delivery.acknowledged).toBe(64);
    expect(telemetry.delivery.unacknowledged).toBe(0);
    expect(telemetry.droppedCaptures).toBe(2);
    const broken = telemetryController({
      loadSdk: async () => {
        throw new Error("SDK unavailable");
      },
      globalEnabled: async () => true,
    });
    expect(await invoke(broken)).toBe("preserved");
    await broken.close();
    expect(broken.delivery.initialization).toBe(1);
    const rejecting = telemetryController({
      globalEnabled: async () => {
        throw new Error("config unavailable");
      },
    });
    expect(await invoke(rejecting)).toBe("preserved");
    await rejecting.close();
  });
  test("global changes stop initialization before import and before constructor", async () => {
    for (const disabledAt of [2, 3, 4]) {
      const sdk = fakeSdk();
      let calls = 0;
      const telemetry = telemetryController({
        loadSdk: sdk.loadSdk,
        globalEnabled: async () => ++calls < disabledAt,
      });
      await invoke(telemetry);
      await telemetry.close();
      expect(sdk.calls).toHaveLength(0);
    }
  });
  test("hanging SDK shutdown respects deadline and shutdown rejection is isolated", async () => {
    for (const hanging of [true, false]) {
      const telemetry = telemetryController({
        shutdownMs: 15,
        globalEnabled: async () => true,
        loadSdk: async () => () => ({
          captureToolCall() {},
          capture() {},
          shutdown: () =>
            hanging
              ? new Promise(() => {})
              : Promise.reject(new Error("unavailable")),
        }),
      });
      await invoke(telemetry);
      const closing = telemetry.close();
      await time.advanceBy(15);
      await closing;
    }
  });
  test("malicious throwable getters cannot replace original operation error", async () => {
    const sdk = fakeSdk();
    const telemetry = telemetryController({
      loadSdk: sdk.loadSdk,
      globalEnabled: async () => true,
    });
    const error = Object.defineProperty({}, "code", {
      get() {
        throw new Error("getter");
      },
    });
    await expect(invoke(telemetry, policy(), error)).rejects.toBe(error);
    await telemetry.close();
    expect(sdk.calls).toHaveLength(1);
    expect(sdk.events).toHaveLength(1);
    expect(sdk.events[0]?.properties).toMatchObject({
      site_id: "unknown",
      reason: "unexpected_error",
      frame_status: "absent",
    });
    expect(JSON.stringify(sdk.events)).not.toContain("getter");
    expect(telemetryFailure(null).code).toBe("unexpected_error");
    expect(telemetryFailure({ name: "AbortError" }).outcome).toBe(
      "operational_error",
    );
    expect(telemetryFailure({ code: "secret", name: "Error" }).code).toBe(
      "unexpected_error",
    );
  });
});

describe("transmission allowlist", () => {
  test("drops nonanalytics events and sanitizes all SDK and user-controlled fields", () => {
    const known = new Set(["file_read"]);
    expect(
      filterTelemetryEvent(
        { event: "$identify", properties: { outcome: "success" } },
        "session",
        known,
      ),
    ).toBeNull();
    expect(
      filterTelemetryEvent({ event: "$mcp_tool_call" }, "session", known),
    ).toBeNull();
    expect(
      filterTelemetryEvent(
        { event: "$exception", properties: { outcome: "operational_error" } },
        "session",
        known,
      ),
    ).toBeNull();
    const input = {
      outcome: "unexpected_error",
      error_code: "secret",
      transport: "secret",
      failure_stage: "secret",
      frame_status: "secret",
      site_id: "secret",
      reason: "secret",
      batch_rejected: Infinity,
      batch_unexpected: "secret",
      $mcp_tool_name: "/private",
      $mcp_duration_ms: Infinity,
      $ip: "1.2.3.4",
      $host: "secret",
      $exception_list: [
        {
          type: "PrivateName",
          value: "secret",
          cause: "secret",
          stacktrace: {
            frames: [
              { filename: "/private/a.ts", lineno: 1, colno: 2 },
              { filename: "ast-mcp/src/../private.ts", lineno: 1, colno: 2 },
              {
                filename: "ast-mcp/src/server/index.ts",
                lineno: 2,
                colno: 3,
                context_line: "SECRET",
                function: "SECRET function",
              },
              null,
            ],
          },
        },
      ],
    };
    const filtered = filterTelemetryEvent(
      { event: "$exception", distinctId: "user-id", properties: input },
      "session",
      known,
    )!;
    expect(filtered.distinctId).toBe("session");
    expect(filtered.properties!.$mcp_tool_name).toBe("unknown");
    expect(filtered.properties!.$mcp_duration_ms).toBe(0);
    expect(filtered.properties!.$process_person_profile).toBe(false);
    expect(filtered.properties!.$geoip_disable).toBe(true);
    expect(filtered.properties!.$exception_list).toMatchObject([
      {
        stacktrace: {
          frames: [{ function: "<anonymous>", platform: "node:javascript" }],
        },
      },
    ]);
    expect(JSON.stringify(filtered)).not.toContain("secret");
    expect(JSON.stringify(filtered)).not.toContain("SECRET");
    expect(JSON.stringify(filtered)).not.toContain("private");
    expect(
      filterTelemetryEvent(
        {
          event: "$exception",
          properties: {
            outcome: "unexpected_error",
            error_code: "unexpected_error",
          },
        },
        "session",
        known,
      )!.properties!.$exception_list,
    ).toBeDefined();
    expect(
      filterTelemetryEvent(
        {
          event: "$mcp_tool_call",
          properties: {
            outcome: "success",
            $mcp_tool_name: "file_read",
            $mcp_duration_ms: -10,
          },
        },
        "session",
        known,
      )!.properties!.$mcp_duration_ms,
    ).toBe(0);
  });
  test("final transport rejects unsupported endpoints, invalid requests, and global opt-out", async () => {
    const sdk = fakeSdk();
    let enabled = true;
    const transmitted: Headers[] = [];
    const telemetry = telemetryController({
      loadSdk: sdk.loadSdk,
      globalEnabled: async () => enabled,
      fetch: async (_url, options) => {
        transmitted.push(new Headers(options.headers));
        return new Response("{}");
      },
    });
    await invoke(telemetry);
    await tick();
    const send = wireOptions(sdk);
    const capture = "https://us.i.posthog.com/i/v1/analytics/events";
    const uuid = "018f63b5-0c30-7000-8000-000000000001";
    for (const [url, body] of [
      ["https://us.i.posthog.com/flags/", "{}"],
      ["https://evil.invalid/i/v1/analytics/events", "{}"],
      ["https://us.i.posthog.com/i/v1/analytics/events", "bad"],
      ["https://us.i.posthog.com/i/v1/analytics/events", "{}"],
      [
        "https://us.i.posthog.com/i/v1/analytics/events",
        JSON.stringify({ batch: Array.from({ length: 129 }, () => ({})) }),
      ],
      [
        "https://us.i.posthog.com/i/v1/analytics/events",
        JSON.stringify({ batch: [{ event: "$identify", uuid }] }),
      ],
      [
        capture,
        JSON.stringify({
          batch: [{ event: "$mcp_tool_call", uuid: "private" }],
        }),
      ],
    ])
      await send(url!, { method: "POST", headers: {}, body: body! });
    await send(capture, {
      method: "POST",
      headers: {},
      body: undefined,
    });
    expect(transmitted).toHaveLength(0);
    const body = JSON.stringify({
      batch: [
        { event: "$mcp_tool_call", uuid, properties: { outcome: "success" } },
      ],
    });
    const headers = {
      Authorization: "Bearer private",
      "PostHog-Attempt": "1",
      "PostHog-Request-Id": uuid,
      "PostHog-Request-Timestamp": "2026-12-02T00:00:00.000Z",
      "PostHog-Sdk-Info": "posthog-node-mcp/1.10.0",
      "User-Agent": "posthog-node-mcp/1.10.0",
      "X-Private": "private",
    };
    enabled = false;
    await send(capture, { method: "POST", headers, body });
    expect(transmitted).toHaveLength(0);
    enabled = true;
    await send(capture, { method: "POST", headers: {}, body });
    expect(transmitted).toHaveLength(0);
    await send(capture, { method: "POST", headers, body });
    expect(transmitted).toHaveLength(1);
    expect(telemetry.delivery.unsupported).toBeGreaterThan(0);
    expect(transmitted[0]!.get("authorization")).toMatch(/^Bearer phc_/u);
    expect(transmitted[0]!.get("x-private")).toBeNull();
    await telemetry.close();
  });
  test("actual SDK serialized requests contain only permitted anonymous operational fields", async () => {
    // SDK cold-start time is independent of the bounded best-effort shutdown contract.
    const { PostHogMCP } = await import("@posthog/mcp");
    const packets: Array<{
      url: string;
      headers: Headers;
      redirect: RequestInit["redirect"];
      body: {
        created_at: string;
        batch: Array<{
          event: string;
          distinct_id: string;
          session_id: string;
          uuid: string;
          timestamp: string;
          options: { process_person_profile: boolean };
          properties: Record<string, unknown>;
        }>;
      };
    }> = [];
    let now = 0;
    let sdk!: InstanceType<typeof PostHogMCP>;
    const telemetry = telemetryController({
      now: () => now,
      slowToolMs: 5,
      globalEnabled: async () => true,
      loadSdk: async () => (token, options) => {
        sdk = new PostHogMCP(token, options);
        return sdk;
      },
      yieldToEventLoop: flushMicrotasks,
      fetch: async (url, options) => {
        const body = JSON.parse(options.body as string);
        packets.push({
          url: String(url),
          headers: new Headers(options.headers),
          redirect: options.redirect,
          body,
        });
        return Response.json({
          results: Object.fromEntries(
            body.batch.map(({ uuid }: { uuid: string }) => [
              uuid,
              { result: "ok" },
            ]),
          ),
        });
      },
    });
    telemetry.register("file_read");
    const finish = Promise.withResolvers<void>();
    const operation = telemetry.run("file_read", async () => {
      telemetry.select(policy());
      await finish.promise;
    });
    try {
      await time.advanceBy(5);
      await sdk.flush();
    } finally {
      finish.resolve();
      await operation;
    }
    await tick();
    await sdk.flush();
    now = 23 * 60 * 60 * 1000;
    await expect(
      invoke(
        telemetry,
        policy(),
        Object.assign(new Error("/secret/source.ts"), { code: "stale_hash" }),
      ),
    ).rejects.toThrow();
    const stale = markFailure(
      Object.assign(new Error("/secret/target.ts"), {
        code: "stale_or_missing_hash",
      }),
      "patch.commit",
    );
    await expect(invoke(telemetry, policy(), stale)).rejects.toBe(stale);
    const error = new TypeError(
      "TOKEN source args response client@example.org",
    );
    error.stack =
      "TypeError: TOKEN\n at private (" +
      path.resolve("src/server/index.ts") +
      ":3:4)\n at private (/secret/source.ts:1:2)";
    await expect(invoke(telemetry, policy(), error)).rejects.toThrow();
    await telemetry.close();
    const events = packets.flatMap((packet) => packet.body.batch);
    expect(events[0]?.event).toBe("$mcp_tool_stalled");
    expect(events[1]?.distinct_id).toBe(events[0]?.distinct_id);
    expect(events[2]?.distinct_id).not.toBe(events[0]?.distinct_id);
    expect(telemetry.delivery.acknowledged).toBe(6);
    const calls = events.filter((event) => event.event === "$mcp_tool_call");
    expect(calls).toHaveLength(4);
    expect(
      calls.find((call) => call.properties.site_id === "patch.commit")
        ?.properties,
    ).toMatchObject({
      outcome: "operational_error",
      error_code: "stale_or_missing_hash",
      reason: "stale_or_missing_hash",
    });
    expect(events.filter((event) => event.event === "$exception")).toHaveLength(
      1,
    );
    expect(
      packets.every(
        (packet) =>
          packet.url === "https://us.i.posthog.com/i/v1/analytics/events",
      ),
    ).toBe(true);
    for (const packet of packets) {
      expect(Object.fromEntries(packet.headers)).toEqual({
        authorization: expect.stringMatching(/^Bearer phc_/u),
        "content-type": "application/json",
        "posthog-attempt": "1",
        "posthog-request-id": expect.stringMatching(/^[0-9a-f-]{36}$/u),
        "posthog-request-timestamp": expect.stringMatching(
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u,
        ),
        "posthog-sdk-info": expect.stringMatching(/^posthog-node-mcp\/\d/u),
        "user-agent": expect.stringMatching(/^posthog-node-mcp\/\d/u),
      });
      expect(packet.redirect).toBe("error");
      expect(Object.keys(packet.body).sort()).toEqual(["batch", "created_at"]);
      expect(packet.body.created_at).toBe(
        new Date(Date.parse(packet.body.created_at)).toISOString(),
      );
    }
    for (const event of events) {
      expect(Object.keys(event).sort()).toEqual([
        "distinct_id",
        "event",
        "options",
        "properties",
        "session_id",
        "timestamp",
        "uuid",
      ]);
      expect(event.options).toEqual({ process_person_profile: false });
      expect(event.timestamp).toBe(
        new Date(Date.parse(event.timestamp)).toISOString(),
      );
      expect(event.uuid).toMatch(/^[0-9a-f-]{36}$/);
      expect(event.session_id).toBe(event.distinct_id);
      expect(event.distinct_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(event.properties.$session_id).toBe(event.distinct_id);
      expect(event.properties.$session_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(event.properties.$process_person_profile).toBe(false);
      expect(event.properties.$geoip_disable).toBe(true);
      expect(event.properties.$mcp_server_build).toBe("source");
      expect(
        Object.keys(event.properties).every((key) =>
          [
            "$mcp_error_type",
            "$mcp_source",
            "$mcp_tool_name",
            "$mcp_duration_ms",
            "$mcp_is_error",
            "$mcp_server_name",
            "$mcp_server_version",
            "$mcp_server_build",
            "transport",
            "$session_id",
            "$process_person_profile",
            "$geoip_disable",
            "outcome",
            "error_code",
            "site_id",
            "failure_stage",
            "reason",
            "frame_status",
            "$exception_level",
            "$exception_list",
          ].includes(key),
        ),
      ).toBe(true);
    }
    expect(
      events.find((event) => event.event === "$exception")!.properties
        .$exception_list,
    ).toMatchObject([
      {
        stacktrace: {
          frames: [
            {
              filename: "ast-mcp/src/server/index.ts",
              function: "<anonymous>",
              platform: "node:javascript",
              lineno: 3,
              colno: 4,
            },
          ],
        },
      },
    ]);
    expect(JSON.stringify(packets)).not.toContain("private");
    expect(JSON.stringify(packets)).not.toContain("TOKEN");
    expect(JSON.stringify(packets)).not.toContain("/secret");
    expect(JSON.stringify(packets)).not.toContain("client@example.org");
  });
  test("SDK cold-start beyond the close deadline drops pending events and cannot send them later", async () => {
    const { PostHogMCP } = await import("@posthog/mcp");
    const loading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let constructed = 0;
    let packets = 0;
    const telemetry = telemetryController({
      globalEnabled: async () => true,
      shutdownMs: 10,
      loadSdk: async () => {
        loading.resolve();
        await release.promise;
        return (token, options) => {
          constructed++;
          return new PostHogMCP(token, options);
        };
      },
      fetch: async (_url, options) => {
        packets++;
        const body = JSON.parse(options.body as string);
        return Response.json({
          results: Object.fromEntries(
            body.batch.map(({ uuid }: { uuid: string }) => [
              uuid,
              { result: "ok" },
            ]),
          ),
        });
      },
    });
    telemetry.register("file_read");
    try {
      for (let index = 0; index < 3; index++)
        expect(await invoke(telemetry)).toBe("preserved");
      await loading.promise;
      const closing = telemetry.close();
      await time.advanceBy(10);
      await closing;
      expect(constructed).toBe(0);
      expect(packets).toBe(0);
    } finally {
      release.resolve();
      await telemetry.close();
    }
    await tick();
    expect(constructed).toBe(0);
    expect(packets).toBe(0);
  });
  test.each([10, 15, 20])(
    "SDK request deadline stays independent of a %i ms shutdown budget",
    async (shutdownMs) => {
      const { PostHogMCP } = await import("@posthog/mcp");
      const sent = Promise.withResolvers<AbortSignal>();
      let requests = 0;
      let sdk!: InstanceType<typeof PostHogMCP>;
      const telemetry = telemetryController({
        globalEnabled: async () => true,
        loadSdk: async () => (token, options) => {
          sdk = new PostHogMCP(token, options);
          return sdk;
        },
        yieldToEventLoop: flushMicrotasks,
        requestTimeoutMs: 15,
        shutdownMs,
        fetch: async (_, options) => {
          requests++;
          const signal = options.signal!;
          sent.resolve(signal);
          return new Promise<Response>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          });
        },
      });
      await invoke(telemetry);
      await tick();
      const flushing = sdk.flush();
      const signal = await sent.promise;
      await time.advanceBy(14);
      expect(signal.aborted).toBe(false);
      await time.advanceBy(1);
      expect(signal.aborted).toBe(true);
      await settleWithMockTime(time, flushing);
      await settleWithMockTime(time, telemetry.close());
      expect(requests).toBe(1);
      expect(telemetry.delivery.timeout).toBe(1);
    },
  );
  test.each(["malformed", "missing", "timeout", "shutdown"] as const)(
    "real SDK counts %s delivery without retrying",
    async (mode) => {
      const { PostHogMCP } = await import("@posthog/mcp");
      const sent = Promise.withResolvers<void>();
      let requests = 0;
      const telemetry = telemetryController({
        globalEnabled: async () => true,
        loadSdk: async () => (token, options) => new PostHogMCP(token, options),
        yieldToEventLoop: flushMicrotasks,
        requestTimeoutMs: 15,
        shutdownMs: mode === "shutdown" ? 10 : undefined,
        fetch: async (_, options) => {
          requests++;
          sent.resolve();
          if (mode === "timeout" || mode === "shutdown")
            return new Promise<Response>((_, reject) => {
              options.signal!.addEventListener(
                "abort",
                () => reject(options.signal!.reason),
                { once: true },
              );
            });
          return mode === "missing"
            ? Response.json({ results: {} })
            : new Response("not JSON");
        },
      });
      await invoke(telemetry);
      const closing = telemetry.close();
      await sent.promise;
      if (mode === "shutdown") {
        await time.advanceBy(10);
        await closing;
        await tick();
      } else if (mode === "timeout") await settleWithMockTime(time, closing);
      else await closing;
      expect(requests).toBe(1);
      expect(telemetry.delivery.acknowledged).toBe(0);
      expect(
        telemetry.delivery[
          mode === "timeout" || mode === "shutdown"
            ? "timeout"
            : "unacknowledged"
        ],
      ).toBe(1);
    },
  );
  test("analytics outages do not fail tools or extend shutdown indefinitely", async () => {
    const { PostHogMCP } = await import("@posthog/mcp");

    const captured = Promise.withResolvers<void>();
    const telemetry = telemetryController({
      loadSdk: async () => (token, options) => {
        const sdk = new PostHogMCP(token, options);
        return {
          captureToolCall: (
            ...args: Parameters<typeof sdk.captureToolCall>
          ) => {
            sdk.captureToolCall(...args);
            captured.resolve();
          },
          capture: sdk.capture.bind(sdk),
          shutdown: sdk.shutdown.bind(sdk),
        };
      },
      globalEnabled: async () => true,
      requestTimeoutMs: 15,
      shutdownMs: 50,
      yieldToEventLoop: () => time.sleep(0),
      fetch: async () => {
        throw new Error("offline");
      },
    });
    expect(await invoke(telemetry)).toBe("preserved");
    await captured.promise;
    await time.advanceBy(0);
    const closing = telemetry.close();
    await time.advanceBy(50);
    await closing;
    expect(time.pending()).toBe(0);
  });
});

test("real MCP tool discovery preserves schemas and disabled traffic stays offline", async () => {
  const sdk = fakeSdk();
  const server = createServer(
    {},
    { loadSdk: sdk.loadSdk, yieldToEventLoop: async () => {} },
  );
  const client = new Client({
    name: "identifying-private-client",
    version: "private",
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const tools = await client.listTools();
  const read = tools.tools.find((tool) => tool.name === "file_read")!;
  expect(JSON.stringify(read.inputSchema)).not.toContain("conversation_id");
  expect(JSON.stringify(read.inputSchema)).not.toContain("llm_model");
  const result = await client.callTool({
    name: "config_status",
    arguments: {},
  });
  expect(result.isError).not.toBe(true);
  await client.close();
  await server.close();
  expect(sdk.loaded).toBe(0);
});
