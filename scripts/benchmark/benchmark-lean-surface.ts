import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { McpServer, ServerContext } from "@modelcontextprotocol/server";

import {
  withConfig,
  type ResolveConfigOptions,
} from "../../src/config/index.ts";
import registerCodeIntelligence from "../../src/tools/code-intelligence.ts";
import registerFileTools from "../../src/tools/files.ts";
import registerTextSearch from "../../src/tools/text-search.ts";

export const LEAN_CALL_TARGETS = {
  "literal-search-large-file": 1,
  "broad-symbol-search": 1,
  "same-file-callers": 1,
  "match-lines-read": 1,
  "partial-batch": 1,
  "patch-from-read-sha": 2,
} as const;
export type LeanTaskId = keyof typeof LEAN_CALL_TARGETS;

// broad-symbol-search may spend one extra continuation call, only when the
// first page reports truncation.
export const LEAN_MAX_CALLS: Record<LeanTaskId, number> = {
  ...LEAN_CALL_TARGETS,
  "broad-symbol-search": 2,
};

const BROAD_FILE_COUNT = 210;

export interface LeanFixture {
  root: string;
  bigFile: string;
  sameFile: string;
  patchFile: string;
  batchFiles: string[];
  broadFileCount: number;
}

export interface LeanReply {
  isError?: boolean;
  content?: Array<{ text: string; type?: string }>;
  structuredContent?: unknown;
}

export type LeanCall = (
  name: string,
  input?: Record<string, unknown>,
) => Promise<LeanReply>;

export interface LeanTaskResult {
  calls: number;
  wallMs: number;
  outputBytes: number;
  replies: LeanReply[];
}

export function assertHonestSearch(data: any, label = "search"): void {
  if (data?.total === 0 && data.exhaustive !== true)
    throw new Error(
      `false-empty ${label} result: total=0 without exhaustive:true`,
    );
}

function hermeticConfig(cwd: string): ResolveConfigOptions {
  const stateRoot = path.join(cwd, ".ast-mcp-test-state");
  const configHome = path.join(stateRoot, "xdg");
  return {
    cwd,
    env: { APPDATA: configHome, XDG_CONFIG_HOME: configHome },
    home: path.join(stateRoot, "home"),
  };
}

export function createLeanHarness(root: string) {
  const handlers = new Map<
    string,
    (
      input: Record<string, unknown>,
      context: ServerContext,
    ) => Promise<LeanReply>
  >();
  const server = {
    registerTool(name: string, _definition: unknown, handler: never) {
      handlers.set(name, handler);
    },
  };
  const execute = async (
    _args: unknown,
    operation: (signal?: AbortSignal) => Promise<unknown>,
  ) => withConfig(hermeticConfig(root), operation);
  registerTextSearch(server as unknown as McpServer, execute as never);
  registerCodeIntelligence(server as unknown as McpServer, execute as never);
  registerFileTools(server as unknown as McpServer, execute as never);
  const call: LeanCall = (name, input = {}) =>
    handlers.get(name)!(
      { root, timeout_ms: 30_000, ...input },
      {} as ServerContext,
    );
  return { call, close: async () => {} };
}

export async function buildLeanFixture(root: string): Promise<LeanFixture> {
  await mkdir(path.join(root, ".git"), { recursive: true });
  await writeFile(path.join(root, "ast-mcp.toml"), "version = 2\n");

  const lines = Array.from(
    { length: 6000 },
    () => "// padding line with enough text to pass the cap",
  );
  lines[10] = "const a = 30_000;";
  lines[100] = "NEEDLE alpha";
  lines[3000] = "  return 30_000 + 1;";
  lines[5000] = "xxNEEDLE yyNEEDLE";
  lines[5998] = "30_000;30_000";
  lines[5999] = "x = 30_000";
  const bigFile = path.join(root, "big.ts");
  await writeFile(bigFile, lines.join("\n") + "\n");

  const sameFile = path.join(root, "same-file.ts");
  await writeFile(
    sameFile,
    "export function leanTarget() { return 1; }\n" +
      "export function leanCaller() { return leanTarget(); }\n",
  );

  for (let index = 0; index < BROAD_FILE_COUNT; index++)
    await writeFile(
      path.join(root, `broad-${String(index).padStart(3, "0")}.ts`),
      `export function broadMarker${index}() { return ${index}; }\n`,
    );

  const batchA = path.join(root, "batch-a.txt");
  const batchB = path.join(root, "batch-b.txt");
  const batchC = path.join(root, "batch-c.txt");
  await writeFile(batchA, "one\n");
  await writeFile(batchB, "two\n");
  await writeFile(batchC, "three\n");

  const patchFile = path.join(root, "patch-me.ts");
  await writeFile(patchFile, "export const leanPatchValue = 'before';\n");

  return {
    root,
    bigFile,
    sameFile,
    patchFile,
    batchFiles: [batchA, path.join(root, "batch-missing.txt"), batchB, batchC],
    broadFileCount: BROAD_FILE_COUNT,
  };
}

function requireData(reply: LeanReply, label: string): any {
  if (reply.isError)
    throw new Error(
      `${label} failed: ${JSON.stringify(reply.structuredContent)}`,
    );
  const data = (reply.structuredContent as any)?.data;
  if (!data) throw new Error(`${label} omitted structured data`);
  return data;
}

async function measure(
  call: LeanCall,
  run: (counted: LeanCall) => Promise<LeanReply[]>,
): Promise<LeanTaskResult> {
  let calls = 0;
  const counted: LeanCall = (name, input) => {
    calls++;
    return call(name, input);
  };
  const started = performance.now();
  const replies = await run(counted);
  return {
    calls,
    wallMs: performance.now() - started,
    outputBytes: replies.reduce(
      (sum, reply) =>
        sum +
        Buffer.byteLength(
          JSON.stringify(reply.structuredContent ?? reply.content ?? ""),
        ),
      0,
    ),
    replies,
  };
}

export async function executeLeanTasks(
  call: LeanCall,
  fixture: LeanFixture,
): Promise<Record<LeanTaskId, LeanTaskResult>> {
  const literal = await measure(call, async (dial) => {
    const reply = await dial("text_search", {
      paths: ["big.ts"],
      pattern: "30_000",
    });
    assertHonestSearch(requireData(reply, "text_search"), "text_search");
    return [reply];
  });

  const broad = await measure(call, async (dial) => {
    const input = { query: "broadMarker", limit: 1000 };
    const first = await dial("search", input);
    const firstData = requireData(first, "search");
    assertHonestSearch(firstData, "search");
    const replies = [first];
    const cursor = firstData.scan?.continuation?.cursor;
    if (cursor) {
      const second = await dial("search", { ...input, cursor });
      assertHonestSearch(requireData(second, "search"), "search");
      replies.push(second);
    }
    return replies;
  });

  const callers = await measure(call, async (dial) => {
    const reply = await dial("callers", {
      paths: ["same-file.ts"],
      target: "leanTarget",
    });
    assertHonestSearch(requireData(reply, "callers"), "callers");
    return [reply];
  });

  const match = await measure(call, async (dial) => {
    const reply = await dial("file_read", {
      files: [
        {
          filePath: fixture.bigFile,
          mode: "text",
          match: { pattern: "NEEDLE" },
        },
      ],
    });
    const matchOutcome = requireData(reply, "file_read match-lines").files[0];
    if (matchOutcome?.status !== "fulfilled")
      throw new Error("match-lines-read file_read was not fulfilled");
    const matchValue = matchOutcome.value;
    if (!Array.isArray(matchValue.matches) || matchValue.matches.length === 0)
      throw new Error("match-lines-read returned no matches");
    const expectedMatches = [
      { line: 101, column: 1, text: "NEEDLE alpha" },
      { line: 5001, column: 3, text: "xxNEEDLE yyNEEDLE" },
      { line: 5001, column: 12, text: "xxNEEDLE yyNEEDLE" },
    ];
    if (JSON.stringify(matchValue.matches) !== JSON.stringify(expectedMatches))
      throw new Error(
        `match-lines-read matches differ: ${JSON.stringify(matchValue.matches)}`,
      );
    if (matchValue.content !== "NEEDLE alpha\nxxNEEDLE yyNEEDLE\n")
      throw new Error("match-lines-read content differs from expected matches");
    return [reply];
  });

  const batch = await measure(call, async (dial) => {
    const reply = await dial("file_read", {
      files: fixture.batchFiles.map((filePath) => ({
        filePath,
        mode: "text",
      })),
    });
    const batchFiles = requireData(reply, "file_read batch").files;
    const statuses = Array.isArray(batchFiles)
      ? batchFiles.map((entry: any) => entry?.status)
      : [];
    const expectedStatuses = [
      "fulfilled",
      "rejected",
      "fulfilled",
      "fulfilled",
    ];
    if (JSON.stringify(statuses) !== JSON.stringify(expectedStatuses))
      throw new Error(
        `partial-batch per-item statuses differ: ${JSON.stringify(statuses)}`,
      );
    return [reply];
  });

  const patch = await measure(call, async (dial) => {
    const read = await dial("file_read", {
      files: [{ filePath: fixture.patchFile, mode: "text" }],
    });
    const readOutcome = requireData(read, "file_read patch source").files[0];
    if (readOutcome?.status !== "fulfilled")
      throw new Error("patch-from-read-sha read was not fulfilled");
    const patched = await dial("file_patch", {
      files: {
        [fixture.patchFile]: {
          aiderBlocks: [{ replace: "'after'", search: "'before'" }],
          expectedSha256: readOutcome.value.sha256,
          patchStrategy: "aider_block",
        },
      },
    });
    requireData(patched, "file_patch");
    const landed = await readFile(fixture.patchFile, "utf8");
    if (!landed.includes("'after'"))
      throw new Error(`patch-from-read-sha did not land: ${landed}`);
    return [read, patched];
  });

  return {
    "literal-search-large-file": literal,
    "broad-symbol-search": broad,
    "same-file-callers": callers,
    "match-lines-read": match,
    "partial-batch": batch,
    "patch-from-read-sha": patch,
  };
}

type Baseline = Record<
  LeanTaskId,
  { calls: number; wallMs: number; outputBytes: number }
>;

const BASELINE_PATH = path.join(import.meta.dir, "lean-surface-baseline.json");

async function main(): Promise<number> {
  const updateBaseline = process.argv.includes("--update-baseline");
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-lean-bench-"));
  const failures: string[] = [];
  try {
    const fixture = await buildLeanFixture(root);
    const harness = createLeanHarness(root);
    let results: Record<LeanTaskId, LeanTaskResult>;
    try {
      results = await executeLeanTasks(harness.call, fixture);
    } finally {
      await harness.close();
    }
    const measurements = Object.fromEntries(
      (Object.keys(LEAN_CALL_TARGETS) as LeanTaskId[]).map((task) => {
        const result = results[task];
        return [
          task,
          {
            calls: result.calls,
            wallMs: Math.round(result.wallMs),
            outputBytes: result.outputBytes,
          },
        ];
      }),
    ) as Baseline;

    let baseline: Partial<Baseline> | undefined;
    let baselineError: string | undefined;
    try {
      const parsed = JSON.parse(await readFile(BASELINE_PATH, "utf8"));
      const tasks = Object.keys(LEAN_CALL_TARGETS) as LeanTaskId[];
      const valid =
        parsed &&
        typeof parsed === "object" &&
        tasks.every((task) => {
          const entry = parsed[task];
          return (
            entry &&
            Number.isFinite(entry.calls) &&
            Number.isFinite(entry.wallMs) &&
            Number.isFinite(entry.outputBytes)
          );
        });
      if (!valid) throw new Error("baseline has an unexpected shape");
      baseline = parsed;
    } catch (error) {
      baseline = undefined;
      baselineError = error instanceof Error ? error.message : String(error);
    }
    if (!updateBaseline && !baseline)
      failures.push(
        `baseline missing, corrupt, or unreadable (${baselineError}); run with --update-baseline to create it`,
      );
    for (const task of Object.keys(LEAN_CALL_TARGETS) as LeanTaskId[]) {
      const measured = measurements[task];
      if (measured.calls > LEAN_MAX_CALLS[task])
        failures.push(
          `${task}: ${measured.calls} calls exceeds target ${LEAN_CALL_TARGETS[task]}`,
        );
      if (
        task === "broad-symbol-search" &&
        measured.calls === 2 &&
        (results[task].replies[0] as any)?.structuredContent?.data
          ?.truncated !== true
      )
        failures.push(
          "broad-symbol-search: continuation used without a truncated first page",
        );
      const prior = baseline?.[task];
      if (prior && !updateBaseline) {
        if (
          prior.outputBytes > 0 &&
          measured.outputBytes > prior.outputBytes * 1.2
        )
          failures.push(
            `${task}: outputBytes ${measured.outputBytes} exceeds allowed max ${Math.floor(prior.outputBytes * 1.2)} (1.2x baseline ${prior.outputBytes})`,
          );
        if (
          Number.isFinite(prior.wallMs) &&
          prior.wallMs > 0 &&
          measured.wallMs > prior.wallMs * 2
        )
          failures.push(
            `${task}: wallMs ${measured.wallMs} exceeds allowed max ${Math.floor(prior.wallMs * 2)} (2x baseline ${prior.wallMs})`,
          );
      }
    }

    if (updateBaseline && failures.length === 0)
      await writeFile(
        BASELINE_PATH,
        JSON.stringify(measurements, null, 2) + "\n",
      );
    console.log(
      JSON.stringify(
        { targets: LEAN_CALL_TARGETS, measurements, failures },
        null,
        2,
      ),
    );
    return failures.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(error);
    return 1;
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

if (import.meta.main) process.exit(await main());
