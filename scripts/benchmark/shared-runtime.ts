import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ProbeOptions } from "../../tests/fixtures/runtime/array-probe";
import type {
  LiveProcess,
  ScenarioLimits,
} from "../../tests/integration/support/live-process";

export const sourceRoot = path.resolve(import.meta.dir, "../..");
type Observation = {
  code?: string;
  ok: boolean;
  milliseconds: number;
  error?: string;
};
export type Measurements = Map<string, Observation[]>;
export function positiveInteger(value: string, limit: number) {
  const result = Number(value);
  if (
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(result) ||
    result < 1 ||
    result > limit
  )
    throw new Error(
      "Expected an integer between 1 and " + limit + ": " + value,
    );
  return result;
}

export function cleanEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        !/^(GIT_|AST_MCP_|BUN_OPTIONS$|BUN_BE_BUN$|NODE_OPTIONS$|CLAUDE_PROJECT_DIR$)/i.test(
          entry[0],
        ),
    ),
  );
}

export async function git(cwd: string, args: string[]) {
  const child = Bun.spawn(
    [
      "git",
      "-c",
      "core.hooksPath=" + path.join(cwd, ".benchmark-no-hooks"),
      "-c",
      "core.autocrlf=false",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    {
      cwd,
      env: {
        ...cleanEnvironment(),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: os.devNull,
        GIT_AUTHOR_EMAIL: "benchmark@example.test",
        GIT_AUTHOR_NAME: "Benchmark",
        GIT_COMMITTER_EMAIL: "benchmark@example.test",
        GIT_COMMITTER_NAME: "Benchmark",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, output, errors] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error("git " + args[0] + ": " + errors.trim());
  return output.trim();
}

export function source(client: number, sample: number) {
  return "export const sample" + client + " = " + sample + ";\n";
}

const policy = [
  "version = 2",
  "[telemetry]",
  "enabled = false",
  "[[paths]]",
  'id = "benchmark"',
  'path = "."',
  'policies = { read = "allow", write = "allow", delete = "allow" }',
  "",
].join("\n");

export async function fixture(root: string, checkout: string, clients: number) {
  await mkdir(root);
  await writeFile(path.join(root, "ast-mcp.toml"), policy);
  await writeFile(
    path.join(root, "anchor.ts"),
    "export const " + checkout + "Anchor = 2026;\n",
  );
  await Promise.all(
    Array.from({ length: clients }, (_, index) =>
      writeFile(path.join(root, "sample" + index + ".ts"), source(index, 0)),
    ),
  );
  await git(root, ["init", "-b", "main"]);
  await git(root, ["add", "--all"]);
  await git(root, ["commit", "-qm", "Create benchmark fixture"]);
}

export async function timed<T>(
  measurements: Measurements,
  label: string,
  work: () => Promise<T>,
) {
  const started = performance.now();
  const entries = measurements.get(label) ?? [];
  measurements.set(label, entries);
  try {
    const result = await work();
    entries.push({ milliseconds: performance.now() - started, ok: true });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    entries.push({
      code:
        typeof error === "object" &&
        error &&
        "code" in error &&
        typeof error.code === "string"
          ? error.code
          : undefined,
      error: message.slice(0, 1500),
      milliseconds: performance.now() - started,
      ok: false,
    });
    throw error;
  }
}

export function summaries(measurements: Measurements) {
  return Object.fromEntries(
    [...measurements].map(([label, entries]) => {
      const durations = entries
        .map((entry) => entry.milliseconds)
        .sort((a, b) => a - b);
      const percentile = (p: number) =>
        durations[Math.ceil(p * durations.length) - 1];
      const failures = entries.filter((entry) => !entry.ok);
      const failureCodes: Record<string, number> = {};
      for (const { code } of failures) {
        const key = code ?? "uncoded";
        failureCodes[key] = (failureCodes[key] ?? 0) + 1;
      }
      const slowestFailureMs = failures.reduce(
        (maximum, entry) => Math.max(maximum, entry.milliseconds),
        0,
      );
      return [
        label,
        {
          attempts: entries.length,
          correct: entries.length - failures.length,
          p50Ms: percentile(0.5),
          p95Ms: percentile(0.95),
          p99Ms: percentile(0.99),
          failureCodes,
          slowestFailureMs: failures.length ? slowestFailureMs : null,
          failures: [...new Set(failures.map((entry) => entry.error))].slice(
            0,
            8,
          ),
        },
      ];
    }),
  );
}

// The single stdio channel is sequential. HTTP can overlap independent calls.
function reliabilityClient(
  live: LiveProcess,
  transport: Scenario["transport"],
  endpoint?: string,
) {
  let session = "";
  let id = 0;
  const modern = transport === "modern";
  const version = modern ? "2026-07-28" : "2025-06-18";
  async function request(
    method: string,
    params: Record<string, unknown>,
    slow = false,
    signal?: AbortSignal,
  ) {
    const notification = method.startsWith("notifications/");
    const requestId = notification ? undefined : ++id;
    const body = JSON.stringify({
      id: requestId,
      jsonrpc: "2.0",
      method,
      params: modern
        ? {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": version,
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          }
        : params,
    });
    let line: string;
    if (!endpoint) {
      live.process.stdin.write(body + "\n");
      await live.process.stdin.flush();
      if (notification) return;
      line = await live.readStdoutLine();
    } else {
      const response = await fetch(endpoint, {
        method: "POST",
        signal,
        body,
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          ...(session ? { "mcp-session-id": session } : {}),
          ...(method !== "initialize"
            ? { "mcp-protocol-version": version }
            : {}),
          ...(modern
            ? { "mcp-method": method, "mcp-name": String(params.name) }
            : {}),
        },
      });
      if (!response.ok)
        throw new Error(
          method + " HTTP " + response.status + ": " + (await response.text()),
        );
      if (method === "initialize") {
        session = response.headers.get("mcp-session-id") ?? "";
        if (!session) throw new Error("missing legacy session");
      }
      if (notification) {
        await response.body?.cancel();
        return;
      }
      if (slow) {
        const decoder = new TextDecoder();
        line = "";
        for await (const chunk of response.body!) {
          line += decoder.decode(chunk, { stream: true });
          await Bun.sleep(2);
        }
        line += decoder.decode();
      } else line = await response.text();
      line =
        line
          .split("\n")
          .findLast((row) => row.startsWith("data:"))
          ?.slice(5) ?? line;
    }
    const reply = JSON.parse(line);
    if (reply.id !== requestId || reply.error || !reply.result)
      throw new Error("invalid " + method + " reply: " + line.slice(0, 400));
    return reply.result;
  }
  async function connect() {
    if (modern) return;
    session = "";
    await request("initialize", {
      capabilities: {},
      clientInfo: { name: "qualification", version: "1" },
      protocolVersion: version,
    });
    await request("notifications/initialized", {});
  }
  async function call(
    name: string,
    args: Record<string, unknown>,
    slow = false,
    signal?: AbortSignal,
  ) {
    const result = await request(
      "tools/call",
      { name, arguments: args },
      slow,
      signal,
    );
    const content = result?.structuredContent;
    if (result?.isError || content?.ok !== true || !content.data)
      throw new Error(
        name + " failed: " + JSON.stringify(result).slice(0, 450),
      );
    return content.data;
  }
  return { call, connect };
}

const transports = ["legacy", "modern", "stdio"] as const;
const modes = [
  "mixed",
  "empty",
  "aider",
  "stalled",
  "long-line",
  "git",
  "unified",
  "slow-reader",
  "refresh",
] as const;

export interface Scenario {
  transport: (typeof transports)[number];
  mode: (typeof modes)[number];
  rounds: number;
  instrument: boolean;
  measureCopies?: boolean;
  source?: string;
  bundle?: boolean;
  debug?: "normal" | "blocked";
  sdk?: boolean;
  reconnect?: boolean;
  cancel?: boolean;
  linked?: boolean;
  inline?: boolean;
  negative?: boolean;
  retainControl?: boolean;
  fragments?: number;
  size?: number;
  count?: number;
  sparse?: boolean;
  fastDrain?: boolean;
  overlapWrites?: boolean;
}

type ProbeEvent = {
  started?: boolean;
  frame?: { length: number; kind: string; stack: string[] };
  done?: string;
  memory?: NodeJS.MemoryUsage;
  transmissions?: number;
  cpuMs?: number;
  copiedBytes?: number;
  blocked?: boolean;
};
const digestText = (text: string) =>
  createHash("sha256").update(text).digest("hex");

export type BenchmarkWorkspace = {
  workspaceId: string;
  checkoutRoot: string;
  selectedRevision: {
    selector: { kind: string; oid?: string };
    resolvedCommitOid: string;
    readOnly: boolean;
  };
};

export function assertWorkspace(
  workspace: BenchmarkWorkspace,
  root: string,
  revision?: { kind: "commit"; oid: string },
) {
  if (!workspace.workspaceId || workspace.checkoutRoot !== root)
    throw new Error("workspace_open selected the wrong checkout");
  const selected = workspace.selectedRevision;
  if (
    selected.selector.kind !== (revision?.kind ?? "working") ||
    selected.readOnly !== Boolean(revision) ||
    (revision &&
      (selected.selector.oid !== revision.oid ||
        selected.resolvedCommitOid !== revision.oid))
  )
    throw new Error("workspace_open selected the wrong revision");
  return workspace.workspaceId;
}

function validateScenario(input: Scenario, checkout: string) {
  const { mode, transport, rounds } = input;
  if (
    !path.isAbsolute(checkout) ||
    !transports.includes(transport) ||
    !modes.includes(mode) ||
    (input.bundle && ["empty", "aider", "stalled"].includes(mode)) ||
    (input.debug === "blocked" && (checkout !== sourceRoot || input.bundle)) ||
    (input.reconnect && (transport !== "legacy" || rounds < 2)) ||
    (transport === "stdio" && (input.cancel || mode === "slow-reader")) ||
    (input.fastDrain && mode !== "slow-reader") ||
    (input.overlapWrites && (mode !== "mixed" || transport === "stdio")) ||
    ((input.inline || input.negative) && mode !== "aider") ||
    ((input.retainControl || input.fragments !== undefined) &&
      mode !== "empty") ||
    (input.sparse && mode !== "long-line") ||
    (mode === "stalled" &&
      (transport === "stdio" ||
        rounds !== 1 ||
        process.platform === "win32" ||
        input.debug ||
        input.cancel ||
        input.sdk ||
        input.count !== undefined ||
        input.size !== undefined ||
        input.measureCopies))
  )
    throw new Error(
      "Unsupported reliability scenario: " + mode + "/" + transport,
    );
}

export async function runReliabilityScenario(
  input: Scenario,
  limits?: ScenarioLimits,
) {
  const {
    transport,
    mode,
    instrument,
    rounds,
    source: checkout = sourceRoot,
  } = input;
  positiveInteger(String(rounds), 100);
  validateScenario(input, checkout);
  const { spawnLiveProcess, guardLiveProcess } =
    await import("../../tests/integration/support/live-process");
  const size = positiveInteger(
    String(
      input.size ??
        (mode === "long-line" || mode === "slow-reader" ? 120_000 : 64),
    ),
    1_048_576,
  );
  const count = positiveInteger(String(input.count ?? 11), 50);
  const fragments = positiveInteger(
    String(input.fragments ?? 524_288),
    1_048_575,
  );
  const sandbox = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "ast-mcp-qualify-")),
  );
  try {
    const main = path.join(sandbox, "main");
    const root = input.linked ? path.join(sandbox, "linked") : main;
    await fixture(main, "main", 1);
    if (input.linked)
      await git(main, ["worktree", "add", "--detach", "--quiet", root, "HEAD"]);
    const keys = Array.from({ length: count }, (_, i) => `note${i}.txt`);
    const content = keys.map(
      (_, i) => "x" + (input.sparse ? "y" : "x").repeat(size - 1) + i + "\n",
    );
    await Promise.all(
      keys.map((file, i) => writeFile(path.join(root, file), content[i]!)),
    );
    const targets = Array.from(
      { length: input.overlapWrites ? 6 : 1 },
      (_, index) => "edit-" + index + ".txt",
    );
    await Promise.all(
      targets.map((file) => writeFile(path.join(root, file), "version 0\n")),
    );
    if (mode === "git") {
      await git(root, ["add", "."]);
      await git(root, ["commit", "-qm", "Add revision fixture"]);
      // A working-tree fallback must disagree with the committed read.
      await writeFile(path.join(root, keys[0]!), "dirty working bytes\n");
    }
    const configHome = path.join(sandbox, "config");
    const state = path.join(sandbox, "state");
    await mkdir(path.join(configHome, "ast-mcp"), { recursive: true });
    await writeFile(
      path.join(configHome, "ast-mcp", "ast-mcp.toml"),
      "version = 2\n[telemetry]\nenabled = " + Boolean(input.sdk) + "\n",
    );
    if (input.sdk)
      await writeFile(
        path.join(root, "ast-mcp.toml"),
        policy.replace("enabled = false", "enabled = true"),
      );
    const blockDebug = input.debug === "blocked";
    const probe = path.join(
      sourceRoot,
      "tests/fixtures/runtime/array-probe.ts",
    );
    const entry = path.join(
      checkout,
      input.bundle ? "dist/ast-mcp.js" : "bin/ast-mcp.ts",
    );
    const args =
      mode === "stalled"
        ? [probe]
        : [
            ...(blockDebug ? [probe] : ["--preload", probe, entry, "mcp"]),
            ...(input.debug ? ["--debug"] : []),
            ...(transport === "stdio"
              ? []
              : ["--transport", "http", "--host", "127.0.0.1", "--port", "0"]),
          ];
    const frames: NonNullable<ProbeEvent["frame"]>[] = [];
    let started = Promise.withResolvers<void>();
    const probes = new Map<
      string,
      ReturnType<typeof Promise.withResolvers<ProbeEvent>>
    >();
    const options: ProbeOptions = {
      source: checkout,
      instrument,
      blockDebug,
      measureCopies: input.measureCopies,
      fragments,
      retainControl: input.retainControl,
      inline: input.inline,
      negative: input.negative,
    };
    const live = spawnLiveProcess(
      process.execPath,
      ["--no-env-file", ...args],
      {
        cwd: root,
        env: {
          ...cleanEnvironment(),
          HOME: sandbox,
          USERPROFILE: sandbox,
          XDG_CONFIG_HOME: configHome,
          APPDATA: configHome,
          LOCALAPPDATA: state,
          XDG_STATE_HOME: state,
          RELIABILITY_PROBE: JSON.stringify(options),
        },
        ipc(message) {
          const event = message as ProbeEvent;
          if (event.frame) frames.push(event.frame);
          if (event.started) started.resolve();
          if (event.done) probes.get(event.done)?.resolve(event);
        },
      },
    );
    void live.process.exited.then((code) => {
      for (const probe of probes.values())
        probe.reject(new Error("probe exited with code " + code));
    });
    const rpc = (name: string) => {
      const done = Promise.withResolvers<ProbeEvent>();
      probes.set(name, done);
      live.process.send(name);
      return done.promise;
    };
    const exercise = async () => {
      let completed = 0;
      let submitted = 0;
      let unverifiedWrites = 0;
      let exits = 0;
      let progressFailures = 0;
      let rejected = 0;
      let memory: NodeJS.MemoryUsage | undefined;
      let transmissions = 0;
      let metrics: ProbeEvent | undefined;
      let pendingCalls = 0;
      let peakPendingCalls = 0;
      let firstStart: number | undefined;
      const completedItem = () => {
        completed++;
        if (firstStart === undefined) return;
        const entries = measurements.get("first") ?? [];
        entries.push({
          milliseconds: performance.now() - firstStart,
          ok: true,
        });
        measurements.set("first", entries);
        firstStart = undefined;
      };
      const measurements: Measurements = new Map();
      if (mode === "stalled") {
        await timed(measurements, "round", async () => {
          await live.waitForStderr(/HTTP child stalled /u);
          if ((await live.waitForExit()) === 0)
            throw new Error("stall reported clean shutdown");
          exits++;
        });
      } else {
        const endpoint =
          transport === "stdio"
            ? undefined
            : (
                await live.waitForStderr(
                  /ast-mcp: listening on (http:\/\/\S+\/mcp)\s/u,
                )
              )[1]!;
        const { connect, call } = reliabilityClient(live, transport, endpoint);
        await connect();
        const revision =
          mode === "git"
            ? {
                kind: "commit" as const,
                oid: await git(root, ["rev-parse", "HEAD"]),
              }
            : undefined;
        async function bind() {
          const opened = await call("workspace_open", {
            directory: root,
            revision,
            storage: { kind: "explicit", path: path.join(sandbox, "storage") },
          });
          return assertWorkspace(opened.workspace, root, revision);
        }
        let workspaceId = await bind();
        const invoke = async (
          name: string,
          args: Record<string, unknown>,
          slow = false,
          signal?: AbortSignal,
        ) => {
          peakPendingCalls = Math.max(peakPendingCalls, ++pendingCalls);
          try {
            return await call(
              name,
              { ...args, workspaceId, revision },
              slow,
              signal,
            );
          } finally {
            pendingCalls--;
          }
        };
        async function read(n: number, hash = false) {
          const selected = keys.slice(0, n);
          submitted += selected.length;
          const result = await (hash
            ? invoke("file_hash", { filePaths: selected })
            : invoke(
                "file_read",
                {
                  files: selected.map((filePath) => ({
                    filePath,
                    mode: "text",
                    ...(mode === "long-line"
                      ? { match: { pattern: "x", maxMatches: 1 } }
                      : {}),
                  })),
                },
                mode === "slow-reader" && !input.fastDrain,
              ));
          if (result.files.length !== selected.length)
            throw new Error("lost batch item");
          for (const [i, file] of selected.entries()) {
            const item = result.files[i];
            if (
              item.status !== "fulfilled" ||
              item.value.sha256 !== digestText(content[i]!)
            )
              throw new Error(
                "invalid " +
                  file +
                  " result: " +
                  JSON.stringify(item).slice(0, 250),
              );
            if (
              !hash &&
              item.value.content !== content[i] &&
              item.value.content !== content[i]!.trimEnd()
            )
              throw new Error("wrong read bytes for " + file);
            if (
              !hash &&
              mode === "long-line" &&
              (item.value.matches.length !== 1 ||
                item.value.matches[0].column !== 1)
            )
              throw new Error("wrong dense selection");
            completedItem();
          }
        }
        async function write(i: number) {
          const before = "version " + i;
          const after = "version " + (i + 1);
          const change =
            mode === "unified"
              ? {
                  patchStrategy: "unified_diff",
                  unifiedDiff: "@@ -1 +1 @@\n-" + before + "\n+" + after + "\n",
                }
              : {
                  patchStrategy: "aider_block",
                  aiderBlocks: [{ search: before, replace: after }],
                };
          const files = Object.fromEntries(
            targets.map((file) => [
              file,
              { expectedSha256: digestText(before + "\n"), ...change },
            ]),
          );
          unverifiedWrites += targets.length;
          submitted += targets.length;
          const response = await invoke("file_patch", { files });
          if (Object.keys(response.files).length !== targets.length)
            throw new Error("lost write result");
          for (const file of targets) {
            const actual = await readFile(path.join(root, file), "utf8");
            if (
              actual !== after + "\n" ||
              response.files[file]?.sha256 !== digestText(actual)
            )
              throw new Error("unverified write for " + file);
            unverifiedWrites--;
            completedItem();
          }
        }
        let generation: string | undefined;
        if (mode === "refresh")
          generation = (await invoke("index", { action: "build" })).generation;
        await rpc("begin");
        for (let i = 0; i < rounds; i++) {
          if (input.reconnect && i > 0) {
            await connect();
            workspaceId = await bind();
          }
          if (input.cancel) {
            const controller = new AbortController();
            const cancelled = invoke(
              "file_hash",
              { filePaths: keys },
              false,
              controller.signal,
            );
            controller.abort();
            await cancelled.then(
              () => {
                throw new Error("cancellation lost");
              },
              (error) => {
                if (error.name !== "AbortError") throw error;
              },
            );
          }
          await timed(measurements, "round", async () => {
            firstStart = performance.now();
            if (mode === "mixed") {
              const batch = [1, 4, 6, count];
              if (transport === "stdio") {
                for (const [j, n] of batch.entries()) await read(n, j === 3);
              } else
                await Promise.all([
                  ...batch.map((n, j) => read(n, j === 3)),
                  ...(input.overlapWrites ? [write(i)] : []),
                ]);
            } else if (mode === "empty") {
              started = Promise.withResolvers<void>();
              let finished = false;
              const pending = rpc(mode).then(() => {
                finished = true;
              });
              await Promise.race([started.promise, pending]);
              await read(1, true);
              if (finished) progressFailures++;
              live.process.send("resume");
              await pending;
            } else if (mode === "aider") {
              await rpc(mode);
              rejected++;
              await read(1, true);
            } else if (mode === "unified" || mode === "refresh") {
              await write(i);
              if (mode === "refresh") {
                const status = await invoke("index_status", {
                  strictRead: true,
                  maxRowsPerTable: 1,
                  timeoutMs: 10_000,
                });
                if (!status.generation || generation === status.generation)
                  throw new Error("missing refreshed generation");
                generation = status.generation;
              }
            } else await read(mode === "git" ? count : 1);
          });
        }
        metrics = await rpc("finish");
        if (
          metrics.cpuMs === undefined ||
          pendingCalls ||
          measurements.get("first")?.length !== rounds
        )
          throw new Error("incomplete reliability measurements");
        if (blockDebug) {
          if (!metrics.blocked) throw new Error("debug writer did not block");
          await rpc("release");
        }
        await Bun.sleep(100);
        const snapshot = await rpc("sample");
        memory = snapshot.memory;
        transmissions = snapshot.transmissions ?? 0;
        if (input.debug) {
          const logs = await readdir(path.join(state, "ast-mcp", "logs"));
          if (!logs.some((name) => name.endsWith(".ndjson")))
            throw new Error("missing debug log");
        }
        if (!memory || (!input.sdk && transmissions))
          throw new Error("invalid probe snapshot");
        if (live.process.exitCode !== null)
          throw new Error("unexpected serving exit");
      }
      const failed = submitted - completed;
      if (failed || unverifiedWrites) throw new Error("incomplete scenario");
      return {
        completed,
        failed,
        rejected,
        exits,
        unverifiedWrites,
        frames,
        progress: mode === "empty" ? progressFailures === 0 : undefined,
        progressFailures,
        memory,
        transmissions,
        cpuMs: metrics?.cpuMs,
        copiedBytes: metrics?.copiedBytes,
        blockedDebug: metrics?.blocked,
        peakPendingCalls,
        firstResultP50Ms: summaries(measurements).first?.p50Ms,
        ...summaries(measurements).round,
      };
    };
    return await guardLiveProcess(live, exercise, limits);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
}
