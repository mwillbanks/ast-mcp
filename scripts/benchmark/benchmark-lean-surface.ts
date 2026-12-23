import {
  copyFile,
  symlink,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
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
import {
  LEAN_CALL_TARGETS,
  type LeanTaskId,
  type Measurements,
  qualifyLean,
  ROUNDS,
} from "./lean-gate.ts";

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

function singleRead(reply: LeanReply, label: string) {
  const { files } = requireData(reply, label);
  if (
    !Array.isArray(files) ||
    files.length !== 1 ||
    files[0]?.status !== "fulfilled"
  )
    throw new Error(label + " expected one fulfilled outcome");
  return files[0].value;
}

function searchPage(reply: LeanReply, label: string) {
  const data = requireData(reply, label);
  assertHonestSearch(data, label);
  if (
    !Array.isArray(data.items) ||
    !data.items.length ||
    data.total !== data.items.length
  )
    throw new Error(`${label} returned missing or inconsistent items`);
  const continues = data.cursor !== undefined;
  if (
    data.truncated !== continues ||
    data.exhaustive !== !continues ||
    (continues &&
      (label !== "search" ||
        typeof data.cursor !== "string" ||
        !data.cursor.length))
  )
    throw new Error(`${label} returned inconsistent continuation metadata`);
  return data;
}

function validateBroadPages(
  pages: ReturnType<typeof searchPage>[],
  count: number,
) {
  const expected = new Map(
    Array.from(
      { length: count },
      (_, index) =>
        [
          `broad-${String(index).padStart(3, "0")}.ts`,
          `broadMarker${index}`,
        ] as const,
    ),
  );
  for (const page of pages) {
    if (
      !Number.isSafeInteger(page.scan?.candidates) ||
      page.scan.candidates < count
    )
      throw new Error("broad-symbol-search candidate count below fixture size");
    for (const item of page.items) {
      if (expected.get(item.path) !== item.name || !expected.delete(item.path))
        throw new Error(
          `broad-symbol-search unexpected or duplicate symbol: ${item.path}`,
        );
    }
  }
  if (expected.size || pages.at(-1).truncated)
    throw new Error("broad-symbol-search incomplete fixture coverage");
}

const patchSource = "export const leanPatchValue = 'before';\n";
const patchResult = "export const leanPatchValue = 'after';\n";

function digest(text: string) {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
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
    const { items } = searchPage(reply, "text_search");
    const hits = items.map(
      ({ path, line, column, text }: Record<string, unknown>) => [
        path,
        line,
        column,
        text,
      ],
    );
    if (
      !Bun.deepEquals(hits, [
        ["big.ts", 11, 11, "const a = 30_000;"],
        ["big.ts", 3001, 10, "  return 30_000 + 1;"],
        ["big.ts", 5999, 1, "30_000;30_000"],
        ["big.ts", 5999, 8, "30_000;30_000"],
        ["big.ts", 6000, 5, "x = 30_000"],
      ])
    )
      throw new Error("literal-search-large-file matches differ from fixture");
    return [reply];
  });

  const broad = await measure(call, async (dial) => {
    const input = { query: "broadMarker", limit: 1000 };
    const first = await dial("search", input);
    const firstData = searchPage(first, "search");
    const pages = [firstData];
    const replies = [first];
    const cursor = firstData.cursor;
    if (cursor) {
      const second = await dial("search", { ...input, cursor });
      pages.push(searchPage(second, "search"));
      replies.push(second);
    }
    validateBroadPages(pages, fixture.broadFileCount);
    return replies;
  });

  const callers = await measure(call, async (dial) => {
    const reply = await dial("callers", {
      paths: ["same-file.ts"],
      target: "leanTarget",
    });
    const { items } = searchPage(reply, "callers");
    const edge = items[0];
    if (
      items.length !== 1 ||
      edge.path !== "same-file.ts" ||
      edge.line !== 2 ||
      edge.caller !== "leanCaller" ||
      edge.callee !== "leanTarget" ||
      JSON.stringify(edge).includes("..")
    )
      throw new Error("same-file-callers returned the wrong call edge");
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
    const matchValue = singleRead(reply, "file_read match-lines");
    if (!matchValue.sha256 || "capabilities" in matchValue)
      throw new Error("match-lines-read expected a lean read with a digest");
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
    const expected = ["one\n", null, "two\n", "three\n"];
    if (
      !Array.isArray(batchFiles) ||
      batchFiles.length !== expected.length ||
      !expected.every((content, index) => {
        const entry = batchFiles[index];
        return content === null
          ? entry?.status === "rejected" && entry.error?.code === "ENOENT"
          : entry?.status === "fulfilled" && entry.value?.content === content;
      })
    )
      throw new Error(
        "partial-batch expected intact siblings and a missing file rejection",
      );
    return [reply];
  });

  const patch = await measure(call, async (dial) => {
    const read = await dial("file_read", {
      files: [{ filePath: fixture.patchFile, mode: "text" }],
    });
    const source = singleRead(read, "file_read patch source");
    if (source.content !== patchSource || source.sha256 !== digest(patchSource))
      throw new Error("patch-from-read-sha source or digest differs");
    const patched = await dial("file_patch", {
      files: {
        [fixture.patchFile]: {
          aiderBlocks: [{ replace: "'after'", search: "'before'" }],
          expectedSha256: source.sha256,
          patchStrategy: "aider_block",
        },
      },
    });
    const receipts = Object.values(
      requireData(patched, "file_patch").files,
    ) as { sha256?: string }[];
    if (receipts.length !== 1 || receipts[0].sha256 !== digest(patchResult))
      throw new Error("patch-from-read-sha result digest differs");
    const landed = await readFile(fixture.patchFile, "utf8");
    if (landed !== patchResult)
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

// Source that produced lean-surface-baseline.json. Never use a moving branch
// or the candidate itself as the latency control.
const REFERENCE = "9bc8bd15360a49b8a230658721878943fc766918";
const BASELINE_PATH = path.join(import.meta.dir, "lean-surface-baseline.json");

export async function sampleLean(): Promise<Measurements> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-lean-bench-"));
  try {
    const fixture = await buildLeanFixture(root);
    const harness = createLeanHarness(root);
    try {
      const results = await executeLeanTasks(harness.call, fixture);
      return Object.fromEntries(
        Object.entries(results).map(
          ([task, { calls, wallMs, outputBytes }]) => [
            task,
            { calls, wallMs, outputBytes },
          ],
        ),
      ) as Measurements;
    } finally {
      await harness.close();
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

// A new process keeps module caches and JIT warmup out of subsequent samples.
function coldSample(script: string): Measurements {
  const child = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      "const harness = await import(process.argv[1]); console.log(JSON.stringify(await harness.sampleLean()))",
      script,
    ],
    { stderr: "inherit" },
  );
  if (!child.success) throw new Error(`Lean sample failed: ${script}`);
  return JSON.parse(child.stdout.toString());
}

async function main() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-lean-control-"));
  try {
    const archive = path.join(root, "reference.tar");
    await Bun.$`git archive --output=${archive} ${REFERENCE} src package.json`;
    await Bun.$`tar -xf ${archive} -C ${root}`;
    await symlink(
      path.resolve("node_modules"),
      path.join(root, "node_modules"),
      "junction",
    );
    const control = path.join(root, "scripts/benchmark", import.meta.file);
    await mkdir(path.dirname(control), { recursive: true });
    await copyFile(import.meta.path, control);
    await copyFile(
      path.join(import.meta.dir, "lean-gate.ts"),
      path.join(path.dirname(control), "lean-gate.ts"),
    );
    const reference: Measurements[] = [];
    const candidate: Measurements[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const pair = [
        [control, reference],
        [import.meta.path, candidate],
      ] as const;
      for (const [script, samples] of round % 2 ? pair.toReversed() : pair)
        samples.push(coldSample(script));
    }
    const update = process.argv.includes("--update-baseline");
    const baseline = update
      ? Object.fromEntries(
          (Object.keys(LEAN_CALL_TARGETS) as LeanTaskId[]).map((task) => [
            task,
            reference
              .map((row) => row[task])
              .sort((a, b) => a.wallMs - b.wallMs)[Math.floor(ROUNDS / 2)],
          ]),
        )
      : JSON.parse(await readFile(BASELINE_PATH, "utf8"));
    console.log(
      JSON.stringify({ referenceSha: REFERENCE, reference, candidate }),
    );
    qualifyLean(baseline, reference, candidate);
    if (update)
      await writeFile(BASELINE_PATH, JSON.stringify(baseline, null, 2) + "\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
