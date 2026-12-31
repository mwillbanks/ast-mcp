import { afterEach, expect, test } from "bun:test";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport, inputRequired } from "@modelcontextprotocol/server";

import packageJson from "../../package.json" with { type: "json" };
import {
  clearConfigCache,
  globalTelemetryEnabled,
  globalConfigPath,
  resolveConfig,
  withResolvedConfig,
  type ResolvedConfig,
} from "../../src/config";
import { configRegistry } from "../../src/config/registry";
import { applyAiderBlockCascade } from "../../src/helpers/aider";
import { toolFailure } from "../../src/helpers/mcp-schema";
import { WorkspaceError } from "../../src/intelligence/workspace/errors";
import { PatchPreparationPool } from "../../src/patch/strategy/worker-client";
import { InputRequiredSignal } from "../../src/runtime/approval";
import {
  applyConfigCore,
  applyConfigPaths,
} from "../../src/runtime/config-write";
import { openDebugLog } from "../../src/runtime/debug-log";
import { markFailure } from "../../src/runtime/failure-origin";
import { readFilesSafely } from "../../src/runtime/file-read";
import { verifyExpectedHash } from "../../src/runtime/policy";
import {
  enableRuntimePressure,
  withPressurePhase,
} from "../../src/runtime/pressure";
import {
  installProcessFailureHandlers,
  type FailureHost,
} from "../../src/runtime/signals";
import { Telemetry, telemetryFailure } from "../../src/runtime/telemetry";
import { createServer } from "../../src/server";
import { configuredExecution } from "../../src/tools/configured";
import { patchContext } from "../support/patch-context";

const directories: string[] = [];
afterEach(async () => {
  await configRegistry.close();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
  clearConfigCache();
});
async function project(enabled = true) {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "ast-mcp-telemetry-integration-"),
  );
  directories.push(root);
  const cwd = path.join(root, "project");
  const home = path.join(root, "home");
  await mkdir(cwd, { recursive: true });
  const env = {
    APPDATA: path.join(home, "AppData", "Roaming"),
    XDG_CONFIG_HOME: path.join(home, ".config"),
  };
  const globalPath = globalConfigPath({ home, env });
  await mkdir(path.dirname(globalPath), { recursive: true });
  await writeFile(globalPath, "version = 2\n[telemetry]\nenabled = true\n");
  await writeFile(
    path.join(cwd, "ast-mcp.toml"),
    "version = 2\n[telemetry]\nenabled = " +
      enabled +
      '\n[mcp.configuration]\nrequire_approval = false\n[[paths]]\nid = "project"\npath = "."\npolicies = {read = "allow", write = "allow", delete = "allow"}\n',
  );
  await writeFile(path.join(cwd, "example.txt"), "private source content");
  return { root, cwd, home, env, globalPath };
}
function capture() {
  const packets: Array<{
    batch: Array<{
      event: string;
      properties: Record<string, unknown>;
      distinct_id: string;
      uuid: string;
    }>;
  }> = [];
  return {
    packets,
    fetch: async (_url: string, options: RequestInit) => {
      const packet: (typeof packets)[number] = JSON.parse(
        options.body as string,
      );
      packets.push(packet);
      return Response.json({
        results: Object.fromEntries(
          packet.batch.map(({ uuid }) => [uuid, { result: "ok" }]),
        ),
      });
    },
  };
}

test.skipIf(process.platform === "win32")(
  "operator debugging and analytics have independent admission and identical filtered wires",
  async () => {
    const { PostHogMCP } = await import("@posthog/mcp");
    const wires = [];
    for (const enabled of [false, true])
      for (const debugging of [false, true]) {
        const options = await project(enabled);
        using _environment = useProjectEnvironment(options.env);
        const debug = await openDebugLog({
          enabled: debugging,
          home: options.home,
          env: {},
        });
        const directory = path.join(options.home, ".local/state/ast-mcp/logs");
        const sink = capture();
        let loads = 0;
        const server = createServer(
          {},
          {
            debug,
            fetch: sink.fetch,
            globalEnabled: async () => enabled,
            loadSdk: async () => {
              loads++;
              return (token, settings) => new PostHogMCP(token, settings);
            },
          },
          {},
          { transport: "http" },
        );
        const execute = configuredExecution(server, server.telemetry, {
          launchCwd: options.cwd,
        });
        const files = [
          {
            filePath: path.join(options.cwd, "missing.ts"),
            lines: [1, 2] as [number, number],
          },
          { filePath: options.cwd },
        ];
        try {
          await expect(
            execute(
              { files },
              () => readFilesSafely(files),
              undefined,
              "file_read",
            ),
          ).rejects.toBeDefined();
        } finally {
          await server.close();
          await debug.close();
        }
        expect(loads).toBe(enabled ? 1 : 0);
        if (debugging) {
          const names = await readdir(directory);
          expect(names).toHaveLength(1);
          const records = (
            await readFile(path.join(directory, names[0]!), "utf8")
          )
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          const start = records.find((row) => row.event === "operation_start");
          expect(start.tool).toBe("file_read");
          expect(records).toContainEqual(
            expect.objectContaining({
              event: "item",
              range: [1, 2],
              index: 0,
              path: files[0]!.filePath,
              operation: start.operation,
            }),
          );
          const local = records.find(
            (row) => row.event === "failure" && row.index === 0,
          );
          expect(local.path).toBe(
            path.join(await realpath(options.cwd), "missing.ts"),
          );
          expect(local.stack).toContain("file-read.ts");
          expect(records.at(-1).event).toBe("shutdown");
          expect(JSON.stringify(records)).not.toContain(
            "private source content",
          );
        } else
          await expect(readdir(directory)).rejects.toMatchObject({
            code: "ENOENT",
          });
        if (!enabled) {
          expect(sink.packets).toHaveLength(0);
          continue;
        }
        expect(sink.packets).toHaveLength(1);
        expect(JSON.stringify(sink.packets)).not.toContain(options.cwd);
        wires.push(
          JSON.parse(
            JSON.stringify(sink.packets, (key, value) =>
              [
                "created_at",
                "timestamp",
                "uuid",
                "distinct_id",
                "session_id",
                "$session_id",
                "$mcp_duration_ms",
              ].includes(key)
                ? "generated"
                : value,
            ),
          ),
        );
      }
    expect(wires[0]).toEqual(wires[1]);
  },
);

test.skipIf(process.platform === "win32")(
  "worker mismatch and interrupted commit share only their own operation IDs offline",
  async () => {
    const { home } = await project(false);
    const debug = await openDebugLog({ enabled: true, home, env: {} });
    const telemetry = new Telemetry({
      debug,
      globalEnabled: async () => false,
    });
    const pressure = enableRuntimePressure(
      undefined,
      undefined,
      undefined,
      debug,
    );
    const pool = new PatchPreparationPool();
    try {
      await Promise.all([
        expect(
          telemetry.run("file_patch", () =>
            pool.prepare("aider_block", {
              ...patchContext(),
              aiderBlocks: [
                { search: "SECRET_MARKER", replace: "private patch" },
              ],
            }),
          ),
        ).rejects.toMatchObject({ code: "aider_no_match" }),
        expect(
          telemetry.run("file_write", () =>
            withPressurePhase(
              "file_write",
              "commit",
              async () => {
                throw new Error("SECRET_MARKER");
              },
              { error: () => "unknown" },
            ),
          ),
        ).rejects.toThrow("SECRET_MARKER"),
      ]);
    } finally {
      pressure.close();
      await telemetry.close();
      await debug.close();
    }
    const directory = path.join(home, ".local/state/ast-mcp/logs");
    const body = await readFile(
      path.join(directory, (await readdir(directory))[0]!),
      "utf8",
    );
    expect(body).not.toContain("SECRET_MARKER");
    expect(body).not.toContain("private patch");
    const events = body
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const worker = events.find(
      (row) => row.event === "worker" && row.phase === "settled",
    );
    const commit = events.find(
      (row) =>
        row.progress?.phase === "commit" && row.progress.outcome === "unknown",
    );
    expect(worker.code).toBe("aider_no_match");
    expect(worker.worker).toBeString();
    expect(worker.operation).not.toBe(commit.operation);
    expect(events.filter((row) => row.event === "operation_end")).toHaveLength(
      2,
    );
  },
);

test("a mixed acknowledgment batch maps terminal outcomes to their originating calls at shutdown", async () => {
  const events: import("../../src/runtime/debug-log").LocalRecord[] = [];
  const telemetry = new Telemetry({
    globalEnabled: async () => true,
    debug: {
      enabled: true,
      dropped: 0,
      write: (record) => events.push(record),
      async close() {},
    },
    fetch: async (_url, options) => {
      const { batch } = JSON.parse(String(options.body));
      expect(batch.length).toBe(2);
      const accepted = batch.find(
        (event: { properties: Record<string, string> }) =>
          event.properties.$mcp_tool_name === "file_read",
      );
      return Response.json({ results: { [accepted.uuid]: { result: "ok" } } });
    },
  });
  const names = ["file_read", "file_write"];
  const gate = Promise.withResolvers<void>();
  const operations = names.map((tool) => {
    telemetry.register(tool);
    return telemetry.run(tool, async () => {
      telemetry.select({
        telemetry: { enabled: true, globalEnabled: true },
      } as ResolvedConfig);
      if (tool === "file_read") await gate.promise;
    });
  });
  await operations[1];
  gate.resolve();
  await operations[0];
  await telemetry.close();
  for (const tool of names) {
    const operation = events.find(
      (row) => row.tool === tool && row.event === "operation_start",
    )!.operation;
    expect(operation).toBeString();
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "delivery",
        operation,
        tool,
        outcome: tool === "file_read" ? "acknowledged" : "unacknowledged",
        status: 200,
      }),
    );
  }
});

test("six synthetic groups and two same-wrapper causes survive the serialized SDK body", async () => {
  const sink = capture();
  const telemetry = new Telemetry({
    globalEnabled: async () => true,
    fetch: sink.fetch,
    transport: "http",
  });
  const cases = [
    [
      "file_patch",
      "patch.preflight",
      "stale_hash",
      "preflight",
      "src/patch/engine.ts",
    ],
    [
      "file_patch",
      "unknown",
      "unexpected_error",
      "unknown",
      "src/patch/engine.ts",
    ],
    [
      "file_read",
      "read.range",
      "line_limit",
      "read",
      "src/runtime/file-read.ts",
    ],
    [
      "file_hash",
      "read.batch",
      "unexpected_error",
      "read",
      "src/tools/configured.ts",
    ],
    [
      "file_patch",
      "patch.worker",
      "unexpected_error",
      "worker",
      "src/patch/strategy/worker.ts",
    ],
    [
      "file_rename",
      "rename.link_probe",
      "EXDEV",
      "rename",
      "src/runtime/file-rename.ts",
    ],
    [
      "file_patch",
      "patch.read",
      "unexpected_error",
      "read",
      "src/patch/engine.ts",
    ],
    [
      "file_patch",
      "patch.commit",
      "unexpected_error",
      "commit",
      "src/patch/engine.ts",
    ],
  ] as const;
  for (const [tool, site, code, , filename] of cases) {
    telemetry.register(tool);
    const error = Object.assign(new TypeError("private"), {
      code: code === "line_limit" ? "execution_failed" : code,
      details:
        code === "line_limit"
          ? { stage: "read", reason: code }
          : { stage: "rename", osCode: code },
      stack:
        site === "unknown"
          ? undefined
          : "TypeError\n at private (" + path.resolve(filename) + ":12:3)",
    });
    if (site !== "unknown") markFailure(error, site);
    await telemetry
      .run(tool, async () => {
        telemetry.select({
          telemetry: { enabled: true, globalEnabled: true },
        } as ResolvedConfig);
        throw site === "patch.read" || site === "patch.commit"
          ? new Error("private wrapper", { cause: error })
          : error;
      })
      .catch(() => {});
  }
  await telemetry.close();
  const events = sink.packets.flatMap(({ batch }) => batch);
  const calls = events.filter(({ event }) => event === "$mcp_tool_call");
  const exceptions = events.filter(({ event }) => event === "$exception");
  expect(calls).toHaveLength(cases.length);
  expect(exceptions).toHaveLength(5);
  expect(telemetry.delivery).toMatchObject({
    admitted: 8,
    filtered: 13,
    attempted: 13,
    acknowledged: 13,
  });
  for (const [tool, site, code, stage, filename] of cases) {
    const properties = {
      $mcp_server_version: packageJson.version,
      $mcp_server_build: "source",
      transport: "http",
      $mcp_tool_name: tool,
      site_id: site,
      failure_stage: stage,
      reason: code,
      outcome:
        code === "unexpected_error" ? "unexpected_error" : "operational_error",
      frame_status: site === "unknown" ? "absent" : "present",
    };
    expect(
      calls.find(({ properties: event }) => event.site_id === site)?.properties,
    ).toMatchObject(properties);
    if (code === "unexpected_error") {
      const exception = exceptions.find(
        ({ properties: event }) => event.site_id === site,
      )!.properties;
      expect(exception).toMatchObject({
        ...properties,
        $exception_list: [
          {
            type: "TypeError",
            value: "Unexpected AST MCP failure",
            stacktrace: {
              frames:
                site === "unknown"
                  ? []
                  : [
                      {
                        filename: "ast-mcp/" + filename,
                        lineno: 12,
                        colno: 3,
                      },
                    ],
            },
          },
        ],
      });
      expect(Object.keys(exception).sort()).toEqual(
        [
          ...Object.keys(properties),
          "$exception_level",
          "$exception_list",
          "$geoip_disable",
          "$mcp_duration_ms",
          "$mcp_error_type",
          "$mcp_is_error",
          "$mcp_server_name",
          "$mcp_source",
          "$process_person_profile",
          "$session_id",
          "error_code",
        ].sort(),
      );
    }
  }
  expect(JSON.stringify(events)).not.toContain("private");
});

test("resolved SDK pair flushes sanitized calls and exceptions with per-event acknowledgments", async () => {
  const sink = capture();
  const telemetry = new Telemetry({
    globalEnabled: async () => true,
    fetch: sink.fetch,
  });
  telemetry.register("file_read");
  await expect(
    telemetry.run("file_read", async () => {
      telemetry.select({
        telemetry: { enabled: true, globalEnabled: true },
      } as ResolvedConfig);
      throw new TypeError("private source");
    }),
  ).rejects.toThrow("private source");
  await telemetry.close();
  const events = sink.packets.flatMap(({ batch }) => batch);
  expect(events.map(({ event }) => event).sort()).toEqual([
    "$exception",
    "$mcp_tool_call",
  ]);
  expect(JSON.stringify(events)).not.toContain("private source");
  expect(new Set(events.map(({ uuid }) => uuid)).size).toBe(2);
  expect(telemetry.delivery.acknowledged).toBe(events.length);
  for (const name of ["@posthog/mcp", "posthog-node"] as const) {
    const { version } = await Bun.file(
      require.resolve(name + "/package.json"),
    ).json();
    expect(
      Bun.semver.satisfies(version, packageJson.devDependencies[name]),
    ).toBe(true);
  }
});

test("hermetic global opt-out preserves explicit legacy and v2 policy semantics", async () => {
  for (const version of [1, 2] as const) {
    const cwd = await mkdtemp(
      path.join(os.tmpdir(), "ast-mcp-telemetry-policy-"),
    );
    directories.push(cwd);
    await writeFile(path.join(cwd, "ast-mcp.toml"), `version = ${version}\n`);
    const config = await resolveConfig({ cwd });
    expect(config.version).toBe(version);
    expect(config.safety.allowTempDirectory).toBe(version === 1);
    expect(config.telemetry).toEqual({ enabled: false, globalEnabled: false });
  }
});

test("SDK inherited environment preserves global opt-out in child processes", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
import { resolveConfig, globalTelemetryEnabled } from ${JSON.stringify(path.resolve("src/config/index.ts"))};
import { Telemetry } from ${JSON.stringify(path.resolve("src/runtime/telemetry.ts"))};
let initialized = 0;
let transmitted = 0;
const telemetry = new Telemetry({
  loadSdk: async () => { initialized++; throw new Error("SDK must stay disabled"); },
  fetch: async () => { transmitted++; throw new Error("Network must stay disabled"); },
});
const config = await resolveConfig();
await telemetry.run("config_status", async () => { telemetry.select(config); });
await telemetry.close();
console.log(JSON.stringify({ enabled: await globalTelemetryEnabled(), initialized, transmitted }));
`,
    ],
    { env: getDefaultEnvironment(), stdout: "pipe", stderr: "pipe" },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(exitCode).toBe(0);
  expect(stderr).toBe("");
  expect(JSON.parse(stdout)).toEqual({
    enabled: false,
    initialized: 0,
    transmitted: 0,
  });
});

test("global opt-out parser reads isolated malformed global source and fails closed", async () => {
  const options = await project();
  expect(await globalTelemetryEnabled(options)).toBe(true);
  await writeFile(
    options.globalPath,
    "version = 2\n[telemetry]\nenabled = false\n",
  );
  expect(await globalTelemetryEnabled(options)).toBe(false);
  await writeFile(
    options.globalPath,
    "version = 2\n[telemetry]\nenabled = 'invalid'\n",
  );
  expect(await globalTelemetryEnabled(options)).toBe(false);
  await rm(options.globalPath);
  expect(await globalTelemetryEnabled(options)).toBe(true);
});

test("config_core persists opt-out while preserving adjacent sections and global ceiling", async () => {
  const options = await project();
  const config = await resolveConfig(options);
  const result = await withResolvedConfig(config, () =>
    applyConfigCore({ telemetry: { enabled: false } }),
  );
  expect(result.changed).toEqual(["telemetry"]);
  const source = await readFile(path.join(options.cwd, "ast-mcp.toml"), "utf8");
  expect(Bun.TOML.parse(source)).toMatchObject({
    telemetry: { enabled: false },
    paths: [{ id: "project" }],
  });
  expect((await resolveConfig(options)).telemetry.enabled).toBe(false);
});

test("actual approval, stale hash, Aider, and workspace conflicts remain operational", async () => {
  const errors: unknown[] = [
    new WorkspaceError("workspace_read_only", "private revision"),
    new InputRequiredSignal(inputRequired({ requestState: "approval" })),
  ];
  try {
    verifyExpectedHash("private", "actual");
  } catch (error) {
    errors.push(error);
  }
  try {
    applyAiderBlockCascade("same\nsame\n", "same", "new");
  } catch (error) {
    errors.push(error);
  }
  for (const error of errors)
    expect(telemetryFailure(error).outcome).toBe("operational_error");
  expect(errors).toHaveLength(4);
  for (const code of [
    "workspace_required",
    "intelligence_budget_exceeded",
    "reference_verification_failed",
    "patch_strategy_arguments",
    "preview_receipt_unknown",
    "preview_receipt_file_mismatch",
    "preview_receipt_session_mismatch",
    "preview_receipt_workspace_changed",
    "preview_receipt_configuration_changed",
    "preview_receipt_integrity",
    "preview_receipt_limit",
    "command_timeout",
    "command_invalid_output",
  ])
    expect(telemetryFailure({ code }).outcome).toBe("operational_error");
});

test("patch and write preflight guards stay operational on the serialized wire", async () => {
  const sink = capture();
  const telemetry = new Telemetry({
    globalEnabled: async () => true,
    fetch: sink.fetch,
  });
  const codes = [
    "sql_assistance_not_applicable",
    "sql_validation_rejected",
    "preview_receipt_sql_changed",
    "preview_receipt_reserved",
    "write_strategy_unsupported",
  ];
  for (const code of codes) {
    const write = code === "write_strategy_unsupported";
    const tool = write ? "file_write" : "file_patch";
    telemetry.register(tool);
    const error = markFailure(
      Object.assign(new Error("private-guard"), { code }),
      write ? "write.preflight" : "patch.preflight",
    );
    await expect(
      telemetry.run(tool, async () => {
        telemetry.select({
          telemetry: { enabled: true, globalEnabled: true },
        } as ResolvedConfig);
        throw error;
      }),
    ).rejects.toBe(error);
  }
  await telemetry.close();
  const events = sink.packets.flatMap(({ batch }) => batch);
  expect(events).toHaveLength(codes.length);
  for (const code of codes) {
    expect(
      events.find(({ properties }) => properties.error_code === code),
    ).toMatchObject({
      event: "$mcp_tool_call",
      properties: {
        outcome: "operational_error",
        reason: code,
        failure_stage: "preflight",
      },
    });
  }
  expect(JSON.stringify(events)).not.toContain("private-guard");
});

test("actual configuration recovery errors produce operational outcomes without exceptions", async () => {
  const options = await project();
  const config = await resolveConfig(options);
  const sink = capture();
  const telemetry = new Telemetry({
    globalEnabled: async () => true,
    fetch: sink.fetch,
  });
  const cases = [
    {
      code: "configuration_missing",
      operation: () =>
        withResolvedConfig(
          { ...config, sources: { ...config.sources, project: undefined } },
          () => applyConfigCore({ telemetry: { enabled: false } }),
        ),
    },
    {
      code: "configuration_empty_patch",
      operation: () => withResolvedConfig(config, () => applyConfigCore({})),
    },
    {
      code: "configuration_path_duplicate",
      operation: () =>
        withResolvedConfig(config, () =>
          applyConfigPaths({
            operations: [
              {
                op: "add",
                rule: {
                  id: "project",
                  path: ".",
                  policies: { read: "allow", write: "allow" },
                },
              },
            ],
          }),
        ),
    },
  ];
  for (const item of cases) {
    await expect(
      telemetry.run("config_core", async () => {
        telemetry.select(config);
        return item.operation();
      }),
    ).rejects.toMatchObject({ code: item.code });
  }
  await telemetry.close();
  const events = sink.packets.flatMap((packet) => packet.batch);
  expect(events).toHaveLength(3);
  expect(
    events.every(
      (event) =>
        event.event === "$mcp_tool_call" &&
        event.properties.outcome === "operational_error",
    ),
  ).toBe(true);
  expect(events.map((event) => event.properties.error_code).sort()).toEqual(
    cases.map((item) => item.code).sort(),
  );
});

test("throw undefined/null/string each remains an unexpected failure with sanitized exception", async () => {
  const sink = capture();
  const telemetry = new Telemetry({
    globalEnabled: async () => true,
    fetch: sink.fetch,
  });
  for (const error of [undefined, null, "private error string"]) {
    let caught = false;
    try {
      await telemetry.run("unknown", async () => {
        telemetry.select({
          telemetry: { enabled: true, globalEnabled: true },
        } as ResolvedConfig);
        throw error;
      });
    } catch (received) {
      caught = true;
      expect(received).toBe(error);
    }
    expect(caught).toBe(true);
  }
  await telemetry.close();
  const events = sink.packets.flatMap((packet) => packet.batch);
  expect(events.filter((event) => event.event === "$exception")).toHaveLength(
    3,
  );
  expect(
    events.filter(
      (event) =>
        event.event === "$mcp_tool_call" &&
        event.properties.outcome === "unexpected_error",
    ),
  ).toHaveLength(3);
  expect(JSON.stringify(events)).not.toContain("private error string");
});

test("stdio startup fatal fallback obeys resolved policy and remains within cleanup deadline", async () => {
  for (const enabled of [true, false]) {
    const options = await project(enabled);
    const sink = capture();
    const telemetry = new Telemetry({
      globalEnabled: async () => true,
      startupConfig: () => resolveConfig(options),
      fetch: sink.fetch,
    });
    telemetry.reportException(new Error("private startup failure"), true);
    await telemetry.close();
    const events = sink.packets.flatMap((packet) => packet.batch);
    expect(events.filter((event) => event.event === "$exception")).toHaveLength(
      enabled ? 1 : 0,
    );
  }
  const sink = capture();
  const unavailable = new Telemetry({
    startupConfig: async () => {
      throw new Error("ambiguous project");
    },
    fetch: sink.fetch,
  });
  unavailable.reportException(new Error("private failure"), true);
  await unavailable.close();
  expect(sink.packets).toHaveLength(0);
  const missing = new Telemetry({ maxPending: 0, fetch: sink.fetch });
  missing.reportException(new Error("saturated"), true);
  await missing.close();
  const disabled = new Telemetry({ fetch: sink.fetch });
  disabled.reportException(new Error("disabled startup"), true);
  await disabled.close();
  expect(sink.packets).toHaveLength(0);
});

function useProjectEnvironment(env: {
  XDG_CONFIG_HOME: string;
  APPDATA: string;
}) {
  const previousXdg = process.env.XDG_CONFIG_HOME;
  const previousAppData = process.env.APPDATA;
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  process.env.APPDATA = env.APPDATA;
  clearConfigCache();
  configRegistry.invalidate();
  return {
    [Symbol.dispose]() {
      if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdg;
      if (previousAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = previousAppData;
      clearConfigCache();
    },
  };
}

test("first rejection stays public while the original hidden fault is captured once", async () => {
  const options = await project();
  using _environment = useProjectEnvironment(options.env);
  const sink = capture();
  const server = createServer(
    {},
    { globalEnabled: async () => true, fetch: sink.fetch },
    {},
    { transport: "stdio" },
  );
  const execute = configuredExecution(server, server.telemetry, {
    launchCwd: options.cwd,
  });
  const secret = "private-fault-path";
  const items = [
    { status: "rejected", error: { code: "file_not_found", message: secret } },
    {
      status: "rejected",
      error: { message: secret, details: { stage: "read" } },
    },
  ];
  try {
    const reply = await execute(
      { filePaths: [path.join(options.cwd, "example.txt")] },
      async () => items,
      undefined,
      "file_hash",
    ).then(() => {
      throw new Error("expected failure");
    }, toolFailure);
    expect(reply.structuredContent).toMatchObject({
      error: { code: "file_not_found" },
    });
  } finally {
    await server.close();
  }
  const sent = sink.packets.flatMap((packet) => packet.batch);
  expect(sent.filter((event) => event.event === "$exception")).toHaveLength(1);
  expect(sent.filter((event) => event.event === "$mcp_tool_call")).toHaveLength(
    1,
  );
  for (const event of sent)
    expect(event.properties).toMatchObject({
      outcome: "unexpected_error",
      batch_rejected: 2,
      batch_unexpected: 1,
      failure_stage: "read",
      transport: "stdio",
    });
  expect(JSON.stringify(sent)).not.toContain(secret);
});

test("a name-only AbortError does not mask a later TypeError in a settled batch", async () => {
  const options = await project();
  using _environment = useProjectEnvironment(options.env);
  const sink = capture();
  const server = createServer({}, { fetch: sink.fetch });
  const execute = configuredExecution(server, server.telemetry, {
    launchCwd: options.cwd,
  });
  const filePath = path.join(options.cwd, "example.txt");
  const faults = [
    Object.assign(new Error("private abort"), { name: "AbortError" }),
    new TypeError("private failure"),
  ];
  try {
    const reply = await execute(
      { files: [{ filePath }] },
      () =>
        readFilesSafely(
          faults.map((error) => ({
            get filePath(): string {
              throw error;
            },
          })),
        ),
      undefined,
      "file_read",
    ).catch(toolFailure);
    expect(reply).toMatchObject({ isError: true });
  } finally {
    await server.close();
  }
  const sent = sink.packets.flatMap((packet) => packet.batch);
  const errors = sent.filter((event) => event.event === "$exception");
  expect(errors).toHaveLength(1);
  expect(errors[0]?.properties).toMatchObject({
    batch_rejected: 2,
    batch_unexpected: 1,
    $exception_list: [{ type: "TypeError" }],
  });
  expect(JSON.stringify(sent)).not.toContain("private");
});

test("mixed reads preserve the source of an unexpected item without exposing the stack", async () => {
  const options = await project();
  using _environment = useProjectEnvironment(options.env);
  const sink = capture();
  const server = createServer(
    {},
    { fetch: sink.fetch },
    {},
    { transport: "http" },
  );
  const execute = configuredExecution(server, server.telemetry, {
    launchCwd: options.cwd,
  });
  const files = [
    { filePath: path.join(options.cwd, "example.txt") },
    { filePath: options.cwd },
    { filePath: options.cwd },
  ];
  try {
    const result = await execute(
      { files },
      () => readFilesSafely(files),
      undefined,
      "file_read",
    );
    expect(result.map((item) => item.status)).toEqual([
      "fulfilled",
      "rejected",
      "rejected",
    ]);
    expect(JSON.stringify(result)).not.toContain("stack");
  } finally {
    await server.close();
  }
  const sent = sink.packets.flatMap((packet) => packet.batch);
  const errors = sent.filter((event) => event.event === "$exception");
  expect(errors).toHaveLength(1);
  expect(errors[0]?.properties).toMatchObject({
    batch_rejected: 2,
    batch_unexpected: 2,
    transport: "http",
    $exception_list: [
      {
        stacktrace: {
          frames: expect.arrayContaining([
            expect.objectContaining({
              filename: "ast-mcp/src/runtime/file-read.ts",
            }),
          ]),
        },
      },
    ],
  });
  expect(JSON.stringify(sent)).not.toContain(options.cwd);
});

for (const enabled of [true, false])
  test(`real MCP calls obey project telemetry ${enabled} and recover after operational failure`, async () => {
    const options = await project(enabled);
    const sink = capture();
    using _environment = useProjectEnvironment(options.env);
    const server = createServer({}, { fetch: sink.fetch });
    const client = new Client(
      { name: "private-client-name", version: "private-version" },
      { capabilities: { roots: {} } },
    );
    client.setRequestHandler("roots/list", async () => ({
      roots: [{ uri: Bun.pathToFileURL(options.cwd).href }],
    }));
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      expect(globalConfigPath()).toBe(options.globalPath);
      expect(await globalTelemetryEnabled()).toBe(true);
      expect((await resolveConfig({ cwd: options.cwd })).telemetry).toEqual({
        enabled,
        globalEnabled: true,
      });
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const before = await client.listTools();
      expect(JSON.stringify(before)).not.toContain("conversation_id");
      const opened = await client.callTool({
        name: "workspace_open",
        arguments: { directory: options.cwd },
      });
      expect(opened.isError).not.toBe(true);
      const workspaceId = (
        opened.structuredContent as {
          data: { workspace: { workspaceId: string } };
        }
      ).data.workspace.workspaceId;
      for (const arguments_ of [{ workspaceId }, {}])
        expect(
          (
            await client.callTool({
              name: "workspace_status",
              arguments: arguments_,
            })
          ).isError,
        ).not.toBe(true);
      expect(
        (
          await client.callTool({
            name: "file_hash",
            arguments: {
              workspaceId,
              filePaths: [
                path.join(options.cwd, "example.txt"),
                path.join(options.cwd, "absent.txt"),
              ],
            },
          })
        ).isError,
      ).not.toBe(true);
      expect(
        (
          await client.callTool({
            name: "file_read",
            arguments: {
              workspaceId,
              files: [
                {
                  filePath: path.join(options.cwd, "absent.txt"),
                  mode: "text",
                },
              ],
            },
          })
        ).isError,
      ).toBe(true);
      expect(
        (
          await client.callTool({
            name: "config_status",
            arguments: { workspaceId },
          })
        ).isError,
      ).not.toBe(true);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
        before.tools.map((tool) => tool.name),
      );
    } finally {
      await client.close();
      await server.close();

      await configRegistry.close();
    }
    const events = sink.packets.flatMap((packet) => packet.batch);
    if (!enabled) {
      expect(events).toHaveLength(0);
      return;
    }
    expect(
      events.filter((event) => event.event === "$mcp_tool_call"),
    ).toHaveLength(6);
    expect(
      events.filter((event) => event.properties.outcome === "success"),
    ).toHaveLength(4);
    expect(
      events.find((event) => event.properties.$mcp_tool_name === "file_hash")
        ?.properties,
    ).toMatchObject({
      outcome: "operational_error",
      batch_rejected: 1,
      batch_unexpected: 0,
    });
    expect(
      events.map((event) => event.properties.$mcp_tool_name).sort(),
    ).toEqual([
      "config_status",
      "file_hash",
      "file_read",
      "workspace_open",
      "workspace_status",
      "workspace_status",
    ]);
    expect(events.filter((event) => event.event === "$exception")).toHaveLength(
      0,
    );
    expect(
      events.filter(
        (event) => event.properties.$mcp_tool_name === "workspace_open",
      ),
    ).toHaveLength(1);
    expect(
      events.filter(
        (event) => event.properties.$mcp_tool_name === "workspace_status",
      ),
    ).toHaveLength(2);
    const failure = events.find(
      (event) => event.properties.outcome === "operational_error",
    )!;
    expect(failure.properties.error_code).toBe("ENOENT");
    expect(failure.properties.$mcp_error_type).toBe("ENOENT");
    expect(
      events.every(
        (event) => typeof event.properties.$mcp_duration_ms === "number",
      ),
    ).toBe(true);
    expect(JSON.stringify(events)).not.toContain("private");
  });

test("fatal callback records before cleanup and analytics failure preserves nonzero exit", async () => {
  for (const throws of [false, true]) {
    const listeners = new Map<string, (error: unknown) => void>();
    const sequence: string[] = [];
    const host: FailureHost = {
      on: (event, listener) => listeners.set(event, listener),
      off: (event) => listeners.delete(event),
      exit: (code) => sequence.push("exit:" + code),
      stderr: { write: () => {} },
    };
    const error = new Error("private fatal");
    const remove = installProcessFailureHandlers(
      () => {
        sequence.push("cleanup");
      },
      host,
      100,
      (received) => {
        expect(received).toBe(error);
        sequence.push("capture");
        if (throws) throw new Error("analytics unavailable");
      },
    );
    listeners.get("uncaughtException")!(error);
    await Promise.resolve();
    expect(sequence).toEqual(["capture", "cleanup", "exit:1"]);
    expect(host.exitCode).toBe(1);
    remove();
    expect(listeners.size).toBe(0);
  }
});

test("project suppression survives selection changes within a single compound operation", async () => {
  const sink = capture();
  const telemetry = new Telemetry({
    globalEnabled: async () => true,
    fetch: sink.fetch,
  });
  await telemetry.run("workspace_status", async () => {
    telemetry.select({
      telemetry: { enabled: false, globalEnabled: true },
    } as ResolvedConfig);
    telemetry.select({
      telemetry: { enabled: true, globalEnabled: true },
    } as ResolvedConfig);
  });
  await telemetry.close();
  expect(sink.packets).toHaveLength(0);
});

test("bundled artifact retains package stack frames with immutable build identifier", async () => {
  const options = await project();
  const dist = path.join(options.root, "with space (package)", "dist");
  await mkdir(dist, { recursive: true });
  const entry = path.join(options.root, "entry.ts");
  await writeFile(
    entry,
    "export { Telemetry } from " +
      JSON.stringify(path.resolve("src/runtime/telemetry.ts")) +
      ";",
  );
  const build = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    format: "esm",
    define: {
      AST_MCP_BUILD_ID: JSON.stringify("a".repeat(40)),
      AST_MCP_SOURCE_FILES: JSON.stringify([
        "dist/ast-mcp.js",
        "dist/workers/patch-strategy-worker.js",
      ]),
    },
  });
  expect(build.success).toBe(true);
  const artifact = path.join(dist, "ast-mcp.js");
  await writeFile(artifact, await build.outputs[0]!.text());
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
import { Telemetry } from ${JSON.stringify(Bun.pathToFileURL(artifact).href)};
const packets = [];
const telemetry = new Telemetry({
  globalEnabled: async () => true,
  fetch: async (_url, options) => {
    const packet = JSON.parse(options.body);
    packets.push(packet);
    return Response.json({
      results: Object.fromEntries(
        packet.batch.map(({ uuid }) => [uuid, { result: "ok" }]),
      ),
    });
  },
});
const error = new Error("private bundled failure");
error.stack = "Error: private\\n at minified (" + ${JSON.stringify(artifact)} + ":25:3)\\n at worker (" + ${JSON.stringify(Bun.pathToFileURL(path.join(dist, "workers", "patch-strategy-worker.js")).href)} + ":51:7)";
try {
  await telemetry.run("file_read", async () => {
    telemetry.select({ telemetry: { enabled: true, globalEnabled: true } });
    throw error;
  });
} catch {}
await telemetry.close();
console.log(JSON.stringify(packets.flatMap(packet => packet.batch).find(event => event.event === "$exception")));
`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(exitCode).toBe(0);
  expect(stderr).toBe("");
  const exception = JSON.parse(stdout);
  expect(exception.properties.$mcp_server_build).toBe("a".repeat(40));
  expect(exception.properties.$exception_list).toMatchObject([
    {
      stacktrace: {
        frames: [
          {
            filename: "ast-mcp/dist/ast-mcp.js",
            function: "<anonymous>",
            platform: "node:javascript",
            lineno: 25,
            colno: 3,
          },
          {
            filename: "ast-mcp/dist/workers/patch-strategy-worker.js",
            function: "<anonymous>",
            platform: "node:javascript",
            lineno: 51,
            colno: 7,
          },
        ],
      },
    },
  ]);
  expect(JSON.stringify(exception)).not.toContain(options.root);
});
