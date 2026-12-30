import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import path from "node:path";

import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import { currentConfig } from "../config";
import {
  toolFailure,
  toolOutputSchema,
  toolSuccess,
} from "../helpers/mcp-schema";
import {
  assertPublishedMutationGeneration,
  withFreshMutationRead,
} from "../intelligence/mutation/service.ts";
import {
  LANGUAGE_CAPABILITY_CATALOG,
  type ParserLanguageId,
} from "../intelligence/parser/index.ts";
import {
  type NativeGrammarSet,
  nativeGrammarSet,
} from "../intelligence/parser/native-pack-selection.ts";
import {
  createNativeProcessTransport,
  isEmbeddedBunExecutable,
} from "../intelligence/parser/native-process.ts";
import { LanceIntelligenceStore } from "../intelligence/storage/index.ts";
import {
  currentWorkspace,
  managedStorageFilter,
  readGitRevisionFile,
  type WorkspaceHandle,
} from "../intelligence/workspace/index.ts";
import { detectAstLanguage } from "../patch/languages";
import { pumpBytes } from "../runtime/bounded-bytes.ts";
import { displayPath } from "../runtime/display-path.ts";
import { nestedWorktreeFilter } from "../runtime/git-worktrees.ts";
import { MAX_SOURCE_BYTES } from "../runtime/match-pattern.ts";
import { assertReadableTree } from "../runtime/path-policy";
import { resolveIntelligencePath } from "../runtime/paths";
import { terminateProcessTree } from "../runtime/subprocess";
import { isTransactionLockArtifact } from "../runtime/transaction-lock";
import {
  acquireWorker,
  parseCacheKey,
  parsedFacts,
  releaseWorker,
  retireWorker,
} from "./code-intelligence-cache.ts";
import type { CompilerAlias, NativeFile } from "./code-intelligence-compute.ts";
import type { CpuJob, CpuReply } from "./code-intelligence-worker.ts";
import { type ConfiguredExecution, localExecution } from "./configured";

const TOOL_NAMES = [
  "map",
  "digest",
  "show",
  "read_symbols",
  "implements",
  "surface",
  "deps",
  "reverse_deps",
  "cycles",
  "graph",
  "search",
  "find_related",
  "callers",
  "callees",
  "trace",
  "impact",
  "context",
  "run",
  "squeeze",
] as const;

const inputSchema = z
  .object({
    budget: z.number().int().positive().max(1_000_000).optional(),
    cursor: z.string().min(1).max(8_192).optional(),
    depth: z.number().int().positive().max(32).optional(),
    detail: z.enum(["names", "signatures", "full"]).optional(),
    direct: z.boolean().optional(),
    file: z.string().min(1).optional(),
    glob: z.string().min(1).optional(),
    hide_ambiguous: z.boolean().optional(),
    hide_external: z.boolean().optional(),
    include_fields: z.boolean().optional(),
    include_private: z.boolean().optional(),
    json: z.boolean().optional(),
    lang: z.string().min(1).optional(),
    languages: z.array(z.string().min(1)).max(64).optional(),
    limit: z.number().int().positive().max(10_000).optional(),
    line: z.number().int().positive().optional(),
    max_members: z.number().int().nonnegative().max(10_000).optional(),
    min_size: z.number().int().positive().max(10_000).optional(),
    mode: z.enum(["deps", "dependents", "tests", "all"]).optional(),
    path: z.string().min(1).optional(),
    paths: z.array(z.string().min(1)).min(1).max(50).optional(),
    pattern: z.string().min(1).optional(),
    query: z.string().min(1).optional(),
    rewrite: z.string().optional(),
    root: z.string().min(1).optional(),
    scan_limit: z.number().int().positive().max(10_000).optional(),
    symbols: z.array(z.string().min(1)).max(100).optional(),
    target: z.string().min(1).optional(),
    tests: z.boolean().optional(),
    text: z.string().optional(),
    timeout_ms: z.number().int().positive().max(300_000).optional(),
    top_k: z.number().int().positive().max(1_000).optional(),
    workspaceId: z.string().min(1).optional(),
    write: z.boolean().optional(),
  })
  .strict();

export type ToolInput = z.infer<typeof inputSchema>;
export type ToolName = (typeof TOOL_NAMES)[number];

// Only per-file unionable tools may resume a scan by cursor; a tail-window
// follow-up would not continue a transitive graph computation.
const CONTINUATION_TOOLS = new Set<ToolName>([
  "digest",
  "find_related",
  "map",
  "run",
  "search",
  "show",
  "surface",
]);

function schemaFor(name: ToolName) {
  const selection = [
    "paths",
    "file",
    "path",
    "root",
    "glob",
    "lang",
    "languages",
    "scan_limit",
  ];
  const output = ["budget", "limit", "top_k", "timeout_ms", "workspaceId"];
  const specific: Record<ToolName, string[]> = {
    map: ["detail", "max_members"],
    digest: ["detail", "max_members"],
    show: ["symbols", "target", "detail"],
    read_symbols: ["symbols"],
    surface: [],
    implements: ["target"],
    deps: ["hide_ambiguous", "hide_external"],
    reverse_deps: ["hide_ambiguous", "hide_external"],
    graph: ["hide_ambiguous", "hide_external"],
    cycles: ["hide_ambiguous", "hide_external"],
    search: ["query", "target"],
    find_related: ["query", "target"],
    callers: ["target", "depth", "direct", "detail"],
    callees: ["target", "depth", "direct", "detail"],
    trace: ["target", "depth", "direct", "detail"],
    impact: [
      "target",
      "depth",
      "direct",
      "detail",
      "hide_ambiguous",
      "hide_external",
    ],
    context: ["target", "depth", "direct", "detail"],
    run: ["pattern", "rewrite", "write", "json"],
    squeeze: ["text", "query"],
  };
  const fields =
    name === "squeeze"
      ? [...output, ...specific[name]]
      : [...selection, ...output, ...specific[name]];
  // Only continuation tools may resume by cursor; advertising it elsewhere
  // would promise a paging parameter the runtime rejects.
  if (CONTINUATION_TOOLS.has(name)) fields.push("cursor");
  if (name === "impact") {
    fields.splice(fields.indexOf("file"), 1);
    fields.splice(fields.indexOf("path"), 1);
  }
  const mask = Object.fromEntries(fields.map((field) => [field, true])) as {
    [K in keyof ToolInput]: true;
  };
  const shape = inputSchema.pick(mask).shape;
  const schema = z.strictObject(
    name === "read_symbols"
      ? {
          ...shape,
          symbols: z.array(z.string().min(1).max(256)).min(1).max(100),
        }
      : shape,
  );
  return schema.superRefine((input, context) => {
    const requireOne = (keys: (keyof ToolInput)[]) => {
      if (!keys.some((key) => (input as ToolInput)[key] !== undefined))
        context.addIssue({
          code: "custom",
          message: `${name} requires ${keys.join(" or ")}; narrow scans with paths or glob`,
          path: [keys[0] as string],
        });
    };
    if (
      [
        "callers",
        "callees",
        "trace",
        "impact",
        "context",
        "implements",
      ].includes(name)
    )
      requireOne(["target"]);
    if (["deps", "reverse_deps"].includes(name)) requireOne(["file", "path"]);
    if (["search", "find_related"].includes(name))
      requireOne(["query", "target", "path"]);
    if (name === "read_symbols") requireOne(["paths", "file", "path", "glob"]);
    if (name === "run") requireOne(["pattern"]);
    if (name === "squeeze") requireOne(["text", "query"]);
  });
}

function toolDescription(name: (typeof TOOL_NAMES)[number]): string {
  const descriptions: Record<(typeof TOOL_NAMES)[number], string> = {
    callees: "Returns native AST call targets for a symbol.",
    callers: "Returns native AST callers of a symbol.",
    context: "Returns token-budgeted native AST context for a symbol.",
    cycles: "Returns import cycles from the native dependency graph.",
    deps: "Returns native forward import dependencies for a file.",
    digest: "Returns a compact native AST module digest.",
    find_related: "Returns structurally related native index entries.",
    graph: "Returns the native file dependency graph.",
    impact: "Returns callers, callees, dependents, and tests for a symbol.",
    implements: "Returns native inheritance and implementation relationships.",
    map: "Returns native AST symbols, imports, and diagnostics by file.",
    read_symbols:
      "Returns definitions and direct callers in request order; incomplete scan is not proof of absence. Too-small budget may reject.",
    reverse_deps: "Returns native reverse import dependencies for a file.",
    run: "Finds structural AST matches, previews rewrites; write=true is disabled; commit through file_patch.",
    search: "Searches native AST symbols and source text.",
    show: "Returns native AST source for selected symbols.",
    squeeze: "Compacts repetitive text into a bounded payload.",
    surface: "Returns exported native AST symbols.",
    trace: "Returns a bounded native call trace.",
  };
  if (name === "squeeze") return descriptions[name];
  const suffix = CONTINUATION_TOOLS.has(name)
    ? " Incomplete/truncated on bulk omissions; narrow scope or retry with top-level cursor."
    : " Incomplete/truncated on bulk omissions; narrow scope.";
  return `${descriptions[name]}${suffix}`;
}

async function requestRoot(input: ToolInput): Promise<string> {
  const config = await currentConfig();
  const workspace = currentWorkspace();
  const projectRoot = workspace?.checkoutRoot ?? config.projectRoot;
  const requested = input.root ?? projectRoot;
  const resolved = await resolveIntelligencePath(
    path.resolve(projectRoot, requested),
  );
  const metadata = await Bun.file(resolved)
    .stat()
    .catch(() => undefined);
  const root = metadata?.isDirectory() ? resolved : path.dirname(resolved);
  assertReadableTree(config, root);
  return root;
}

function relative(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

export { displayPath };

// The compute worker emits result paths via `relative(root, ...)`; rewrite
// only its display fields here so internal paths and graph resolution in the
// worker stay untouched.
export function displayResultPaths(
  payload: unknown,
  replacements: ReadonlyMap<string, string>,
): unknown {
  if (replacements.size === 0) return payload;
  const rewrite = (value: unknown): unknown => {
    if (typeof value === "string")
      return value
        .split(" -> ")
        .map((part) => replacements.get(part) ?? part)
        .join(" -> ");
    if (Array.isArray(value)) {
      let changed = false;
      const next = value.map((entry) => {
        const rewritten = rewrite(entry);
        if (rewritten !== entry) changed = true;
        return rewritten;
      });
      return changed ? next : value;
    }
    if (value && typeof value === "object") {
      let changed = false;
      const entries = Object.entries(value).map(([key, entry]) => {
        if (
          typeof entry === "string" &&
          (key === "path" || key === "from" || key === "to")
        ) {
          const replacement = replacements.get(entry);
          if (replacement !== undefined) {
            if (replacement !== entry) changed = true;
            return [key, replacement];
          }
        }
        const rewritten =
          Array.isArray(entry) || (entry && typeof entry === "object")
            ? rewrite(entry)
            : entry;
        if (rewritten !== entry) changed = true;
        return [key, rewritten];
      });
      return changed ? Object.fromEntries(entries) : value;
    }
    return value;
  };
  return rewrite(payload);
}

async function boundedGitInventory(
  directory: string,
  args: string[],
  signal?: AbortSignal,
) {
  throwIfAborted(signal);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name, value]) => value !== undefined && !name.startsWith("GIT_"),
    ),
  ) as Record<string, string>;
  env.GIT_OPTIONAL_LOCKS = "0";
  const child = Bun.spawn(["git", "-C", directory, ...args], {
    detached: process.platform !== "win32",
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  let termination: Promise<void> | undefined;
  let exceeded: Error | undefined;
  const terminate = () => {
    termination ??= terminateProcessTree(child, {
      ensureDescendantsExit: true,
      graceMs: 250,
    });
  };
  signal?.addEventListener("abort", terminate, { once: true });
  if (signal?.aborted) terminate();
  const collect = async (
    stream: ReadableStream<Uint8Array>,
    limit: number,
    inventory: boolean,
  ) => {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    let paths = 0;
    for await (const chunk of stream) {
      bytes += chunk.byteLength;
      if (inventory) for (const byte of chunk) if (byte === 0) paths += 1;
      if (bytes > limit || paths > MAX_CANDIDATE_PATHS) {
        exceeded ??= capacityError(
          inventory
            ? "Git inventory exceeds 100000 paths or 16 MiB"
            : "Git diagnostics exceed 16 KiB",
        );
        terminate();
      }
      if (!exceeded) chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      collect(child.stdout, MAX_REQUEST_BYTES, true),
      collect(child.stderr, 16 * 1024, false),
    ]);
    throwIfAborted(signal);
    if (exceeded) throw exceeded;
    return { code, stdout, stderr: stderr.toString("utf8").trim() };
  } catch (error) {
    terminate();
    throw error;
  } finally {
    signal?.removeEventListener("abort", terminate);
    if (termination) await termination;
  }
}

async function revisionFilePaths(
  workspace: WorkspaceHandle,
  signal?: AbortSignal,
  scopes: string[] = [],
): Promise<string[]> {
  throwIfAborted(signal);
  const revision = workspace.selectedRevision;
  const args =
    revision.selector.kind === "index"
      ? ["ls-files", "-z"]
      : [
          "ls-tree",
          "-r",
          "--name-only",
          "-z",
          revision.resolvedCommitOid as string,
        ];
  if (scopes.length)
    args.push("--", ...scopes.map((scope) => `:(literal)${scope}`));
  const { code, stderr, stdout } = await boundedGitInventory(
    workspace.checkoutRoot,
    args,
    signal,
  );
  if (code !== 0)
    throw Object.assign(
      new Error(stderr || `Git failed with exit code ${code}`),
      { code: "workspace_git_failure", retryable: false },
    );
  const isManaged = managedStorageFilter(
    workspace.checkoutRoot,
    workspace.storageDomain.storagePath,
  );
  const files = Buffer.from(stdout)
    .toString("utf8")
    .split("\0")
    .filter(
      (file) =>
        file.length > 0 && !isTransactionLockArtifact(file) && !isManaged(file),
    );
  if (files.length > MAX_CANDIDATE_PATHS)
    throw capacityError("File inventory exceeds 100000 paths");
  return files.sort();
}

function explicitPaths(input: ToolInput): string[] {
  return [
    ...(input.paths ?? []),
    ...(input.file ? [input.file] : []),
    ...(input.path ? [input.path] : []),
  ];
}

function requestedRelativePaths(input: ToolInput, root: string): string[] {
  return explicitPaths(input).map((value) => {
    const absolute = path.resolve(root, value);
    const relativePath = relative(root, absolute);
    if (
      relativePath === ".." ||
      relativePath.startsWith("../") ||
      path.isAbsolute(relativePath)
    )
      throw Object.assign(
        new Error("Revision path must stay inside the selected workspace"),
        { code: "workspace_mismatch", retryable: true },
      );
    return relativePath.replace(/\/+$/u, "");
  });
}

function selectedRevisionPaths(
  input: ToolInput,
  root: string,
  workspace: WorkspaceHandle,
  repositoryPaths: string[],
): string[] {
  const requested = requestedRelativePaths(input, root);
  const glob = input.glob ? new Bun.Glob(input.glob) : undefined;
  return repositoryPaths
    .map((repositoryPath) => path.join(workspace.checkoutRoot, repositoryPath))
    .filter((absolute) => {
      const candidate = relative(root, absolute);
      if (
        candidate === ".." ||
        candidate.startsWith("../") ||
        path.isAbsolute(candidate)
      )
        return false;
      if (
        requested.length > 0 &&
        !requested.some(
          (item) => candidate === item || candidate.startsWith(`${item}/`),
        )
      )
        return false;
      return !glob || glob.match(candidate);
    })
    .sort();
}

async function requestedFiles(
  input: ToolInput,
  root: string,
  signal?: AbortSignal,
): Promise<string[]> {
  throwIfAborted(signal);
  const workspace = currentWorkspace();
  if (workspace && workspace.selectedRevision.selector.kind !== "working") {
    const scopes = requestedRelativePaths(input, root).map((entry) =>
      relative(workspace.checkoutRoot, path.resolve(root, entry)),
    );
    if (!scopes.length && root !== workspace.checkoutRoot)
      scopes.push(relative(workspace.checkoutRoot, root));
    const repositoryPaths = await revisionFilePaths(workspace, signal, scopes);
    throwIfAborted(signal);
    return selectedRevisionPaths(input, root, workspace, repositoryPaths);
  }
  const isManagedStorage = managedStorageFilter(
    workspace?.checkoutRoot ?? root,
    workspace?.storageDomain.storagePath,
  );
  const nested = await nestedWorktreeFilter(workspace?.checkoutRoot ?? root);
  const isManaged = (file: string) =>
    isManagedStorage(file) ||
    nested(file) ||
    isTransactionLockArtifact(file, root);
  const explicit = explicitPaths(input);
  if (explicit.length) {
    const files: string[] = [];
    for (const value of explicit) {
      throwIfAborted(signal);
      const absolute = path.resolve(root, value);
      if (isManaged(absolute)) continue;
      const resolved = await resolveIntelligencePath(absolute);
      if (isManaged(resolved)) continue;
      const metadata = await Bun.file(resolved)
        .stat()
        .catch(() => undefined);
      if (metadata?.isFile()) files.push(resolved);
      else if (metadata?.isDirectory()) {
        for await (const entry of new Bun.Glob(input.glob ?? "**/*").scan({
          absolute: true,
          cwd: resolved,
          dot: false,
          followSymlinks: false,
          onlyFiles: true,
        })) {
          throwIfAborted(signal);
          if (isManaged(entry)) continue;
          if (files.length >= MAX_CANDIDATE_PATHS)
            throw capacityError("File inventory exceeds 100000 paths");
          files.push(entry);
          if (files.length % 128 === 0) await Bun.sleep(0);
        }
      }
    }
    return [...new Set(files)].sort();
  }
  const files: string[] = [];
  for await (const entry of new Bun.Glob(input.glob ?? "**/*").scan({
    absolute: true,
    cwd: root,
    dot: false,
    followSymlinks: false,
    onlyFiles: true,
  })) {
    throwIfAborted(signal);
    if (
      !isManaged(entry) &&
      !entry.includes(`${path.sep}node_modules${path.sep}`) &&
      !entry.includes(`${path.sep}.git${path.sep}`) &&
      !entry.includes(`${path.sep}.ast-mcp${path.sep}`)
    ) {
      if (files.length >= MAX_CANDIDATE_PATHS)
        throw capacityError("File inventory exceeds 100000 paths");
      files.push(entry);
      if (files.length % 128 === 0) await Bun.sleep(0);
    }
  }
  return files.sort();
}

/** Shared candidate inventory for live scans: request root plus requested files. */
export async function resolveScanCandidates(
  input: ToolInput,
  signal?: AbortSignal,
): Promise<{ files: string[]; root: string }> {
  throwIfAborted(signal);
  const root = await requestRoot(input);
  const files = await requestedFiles(input, root, signal);
  throwIfAborted(signal);
  return { files, root };
}

type BudgetOmission = "sourceSize" | "sourceBytes" | "parsedFacts";
type ScanOmissions = {
  scanLimit: number;
  unreadable: number;
  unsupported: number;
} & Record<BudgetOmission, number>;

export type ScanCoverage = {
  candidates: number;
  // Internal carrier only: compactScan strips this; results expose just the top-level cursor.
  continuation?: { cursor: string };
  eligible: number;
  exhaustive: boolean;
  omittedPaths: {
    scanLimit: string[];
    unreadable: string[];
    unsupported: string[];
    sourceSize: string[];
    sourceBytes: string[];
    parsedFacts: string[];
  };
  omittedPathsTruncated: boolean;
  omissions: ScanOmissions;
  parsed: number;
  truncated: boolean;
};

export const MAX_OMITTED_PATHS = 20;

function invalidScanCursor(): Error {
  return Object.assign(new Error("Invalid scan continuation cursor"), {
    code: "invalid_scan_cursor",
    retryable: false,
    suggestedNextCall: "Retry without cursor",
  });
}

/**
 * Opaque scan cursor: base64url JSON {v:2, fp, nextPath}. `fp` binds the
 * cursor to the scan that minted it; `nextPath` is looked up in the current
 * eligible list instead of trusting a bare offset.
 */
export type ScanCursor = { v: 2; fp: string; nextPath: string };

export function encodeScanCursor(fp: string, nextPath: string): string {
  const cursor: ScanCursor = { v: 2, fp, nextPath };
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

export function decodeScanCursor(cursor: string): ScanCursor {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString(),
    );
    if (
      !value ||
      typeof value !== "object" ||
      (value as { v?: unknown }).v !== 2 ||
      typeof (value as { fp?: unknown }).fp !== "string" ||
      !(value as { fp: string }).fp ||
      typeof (value as { nextPath?: unknown }).nextPath !== "string" ||
      !(value as { nextPath: string }).nextPath
    )
      throw invalidScanCursor();
    const { fp, nextPath } = value as ScanCursor;
    return { v: 2, fp, nextPath };
  } catch (error) {
    throw (error as { code?: string })?.code === "invalid_scan_cursor"
      ? error
      : invalidScanCursor();
  }
}

function scanFingerprint(
  name: ToolName,
  input: ToolInput,
  root: string,
  workspace: WorkspaceHandle | undefined,
  projectRoot: string,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        name,
        explicitPaths(input),
        input.paths ?? null,
        input.glob ?? null,
        input.root ?? root,
        input.lang ?? null,
        input.languages ?? null,
        workspace?.workspaceId ?? workspace?.checkoutRoot ?? projectRoot,
        workspace?.selectedRevision.revisionId ??
          workspace?.selectedRevision.selector ??
          null,
        input.query ?? null,
        input.target ?? null,
        input.pattern ?? null,
        input.symbols ?? null,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
}

export async function sourceFor(
  filePath: string,
  workspace: WorkspaceHandle | undefined,
  signal?: AbortSignal,
  maxBytes = MAX_SOURCE_BYTES,
): Promise<string> {
  let source = "";
  await streamSource(
    filePath,
    workspace,
    signal,
    async (part) => {
      source += part;
      return true;
    },
    maxBytes,
  );
  return source;
}

/** Results remain provisional until the complete source passes its byte cap and Git exits. */
export async function streamSource(
  filePath: string,
  workspace: WorkspaceHandle | undefined,
  signal: AbortSignal | undefined,
  consume: (part: string, signal?: AbortSignal) => Promise<boolean>,
  maxBytes = MAX_SOURCE_BYTES,
) {
  throwIfAborted(signal);
  const overflow = () => capacityError("Source exceeds the parser byte limit");
  const historical =
    workspace && workspace.selectedRevision.selector.kind !== "working";
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let active = true;
  let decodedBytes = 0;
  let first = true;
  const feed = async (
    bytes: Uint8Array | undefined,
    sinkSignal?: AbortSignal,
  ) => {
    // A complete valid tail needs no decoding. Flush any incomplete prefix;
    // the next valid chunk cannot begin with its continuation bytes.
    if (!active && historical) return;
    if (!active && bytes && isUtf8(bytes)) {
      decodedBytes += Buffer.byteLength(decoder.decode()) + bytes.length;
    } else {
      let part = bytes
        ? decoder.decode(bytes, { stream: true })
        : decoder.decode();
      if (!part) return;
      if (first && !historical && part.startsWith("\uFEFF"))
        part = part.slice(1);
      first = false;
      decodedBytes += Buffer.byteLength(part);
      if (active && part) active = await consume(part, sinkSignal);
    }
    // Preserve the working source cap after replacement of invalid UTF-8.
    if (!historical && decodedBytes > maxBytes) throw overflow();
  };
  if (historical) {
    try {
      await readGitRevisionFile(
        workspace.git,
        workspace.selectedRevision,
        filePath,
        signal,
        maxBytes,
        feed,
      );
    } catch (error) {
      if ((error as { code?: string })?.code === "git_output_limit_exceeded")
        throw overflow();
      throw error;
    }
  } else {
    const file = Bun.file(filePath);
    if ((await file.stat()).size > maxBytes) throw overflow();
    await pumpBytes(
      file.stream(),
      { signal, limit: maxBytes, overflow },
      (bytes) => feed(bytes, signal),
    );
  }
  throwIfAborted(signal);
  await feed(undefined, signal);
}

function abortError(signal: AbortSignal): Error {
  if (
    signal.reason instanceof Error &&
    "code" in signal.reason &&
    typeof signal.reason.code === "string"
  )
    return signal.reason;
  return Object.assign(new Error("Code intelligence request was aborted"), {
    code: "aborted",
    retryable: true,
  });
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

const LANGUAGE_EXTENSIONS = LANGUAGE_CAPABILITY_CATALOG.flatMap((entry) =>
  entry.extensions.map((extension) => ({ entry, extension })),
).sort((left, right) => right.extension.length - left.extension.length);

export function catalogLanguage(
  filePath: string,
  requested?: string,
): ParserLanguageId | null {
  if (requested) {
    return (
      LANGUAGE_CAPABILITY_CATALOG.find(
        (entry) => entry.languageId === requested,
      )?.languageId ?? null
    );
  }
  const name = path.basename(filePath).toLowerCase();
  return (
    LANGUAGE_EXTENSIONS.find(({ extension }) =>
      name.endsWith(extension.toLowerCase()),
    )?.entry.languageId ??
    detectAstLanguage(filePath) ??
    null
  );
}

async function loadFiles(
  input: ToolInput,
  signal: AbortSignal,
  cpu: RequestCpu,
  name: ToolName,
): Promise<{ files: NativeFile[]; root: string; scan: ScanCoverage }> {
  throwIfAborted(signal);
  // Only continuation tools may resume by cursor; a hand-supplied cursor on
  // a transitive tool would window the scan and misreport tail-only coverage.
  if (input.cursor && !CONTINUATION_TOOLS.has(name)) throw invalidScanCursor();
  const explicit = explicitPaths(input);
  const exactCandidate = !input.glob && explicit.length === 1;
  // Start a dedicated worker during inventory for known broad scans.
  if (!exactCandidate) cpu.start();
  const root = await requestRoot(input);
  const selected = await requestedFiles(input, root, signal);
  throwIfAborted(signal);
  const config = await currentConfig();
  const workspace = currentWorkspace();
  const allowedLanguages = input.languages
    ? new Set(input.languages)
    : undefined;
  const eligible: Array<{ language: ParserLanguageId; path: string }> = [];
  const unsupported: string[] = [];
  for (const [index, filePath] of selected.entries()) {
    if (index % 64 === 0) await Bun.sleep(0);
    throwIfAborted(signal);
    const language = catalogLanguage(filePath, input.lang);
    const catalog = language
      ? LANGUAGE_CAPABILITY_CATALOG.find(
          (entry) => entry.languageId === language,
        )
      : undefined;
    if (
      config.files.read.modes.includes("ast") &&
      catalog?.structuralOperations.parse &&
      (!allowedLanguages || allowedLanguages.has(language as string))
    )
      eligible.push({ language: language as ParserLanguageId, path: filePath });
    else unsupported.push(displayPath(root, filePath, workspace?.checkoutRoot));
  }
  const fingerprint = scanFingerprint(
    name,
    input,
    root,
    workspace,
    config.projectRoot,
  );
  let scanStart = 0;
  if (input.cursor) {
    const decoded = decodeScanCursor(input.cursor);
    if (decoded.fp !== fingerprint) throw invalidScanCursor();
    scanStart = eligible.findIndex(
      (item) => relative(root, item.path) === decoded.nextPath,
    );
    if (scanStart < 0) throw invalidScanCursor();
  }
  const scanLimit = input.scan_limit ?? 500;
  const selectedEligible = eligible.slice(scanStart, scanStart + scanLimit);
  const limited = eligible
    .slice(scanStart + scanLimit)
    .map((item) => displayPath(root, item.path, workspace?.checkoutRoot));
  const files: NativeFile[] = [];
  const unreadable: string[] = [];
  const budgetPaths: Record<BudgetOmission, string[]> = {
    sourceSize: [],
    sourceBytes: [],
    parsedFacts: [],
  };
  const exactFile =
    exactCandidate &&
    selected.length === 1 &&
    path.resolve(root, explicit[0] as string) === selected[0];
  const cacheScope = exactFile
    ? JSON.stringify([
        workspace?.checkoutRoot ?? config.projectRoot,
        workspace?.selectedRevision.revisionId ?? null,
        config.generation,
      ])
    : undefined;
  const packs = await nativeGrammarSet(
    selectedEligible.map((item) => item.language),
    config,
    workspace?.checkoutRoot ?? config.projectRoot,
    { allowDownload: true, signal },
  );
  if (packs) await cpu.useNativePacks(packs);
  throwIfAborted(signal);
  if (exactFile) cpu.enableReuse();
  let sourceBytes = 0;
  let transferredBytes = 0;
  let stoppedAt: number | undefined;
  const concurrency = exactFile ? 1 : 4;
  const extraCpus: RequestCpu[] = [];
  if (!exactFile) {
    for (let slot = 1; slot < concurrency; slot++) {
      const extra = cpu.fork();
      extraCpus.push(extra);
    }
  }
  const cpus = [cpu, ...extraCpus];
  const displayFor = (entry: { path: string }) =>
    displayPath(root, entry.path, workspace?.checkoutRoot);
  type ChunkOutcome =
    | { state: "error"; error: unknown }
    | {
        state: "ok";
        source: string;
        facts: NativeFile["facts"];
        transferred: number;
      }
    | { state: "parse-capacity"; source: string; transferred: number }
    | { state: "parse-error"; source: string; error: unknown }
    | { state: "source-too-large" }
    | { state: "stat-too-large" };
  try {
    for (
      let chunkStart = 0;
      chunkStart < selectedEligible.length && stoppedAt === undefined;
      chunkStart += concurrency
    ) {
      throwIfAborted(signal);
      const chunk = selectedEligible.slice(
        chunkStart,
        chunkStart + concurrency,
      );
      // Reads and parses run concurrently within the chunk on separate
      // single-job workers (the worker protocol has no job id, so one
      // worker still handles exactly one job at a time). Outcomes are
      // charged and emitted below in scan order.
      const outcomes = await Promise.all(
        chunk.map(async (item, slot): Promise<ChunkOutcome> => {
          const workerCpu = cpus[slot % cpus.length]!;
          try {
            if (
              (!workspace ||
                workspace.selectedRevision.selector.kind === "working") &&
              (await Bun.file(item.path).stat()).size > MAX_SOURCE_BYTES
            )
              return { state: "stat-too-large" };
            let source: string;
            try {
              source = await sourceFor(
                item.path,
                workspace,
                signal,
                MAX_SOURCE_BYTES,
              );
            } catch (error) {
              if (
                (error as { code?: string })?.code ===
                "intelligence_budget_exceeded"
              )
                return { state: "source-too-large" };
              throw error;
            }
            const before = workerCpu.transferredBytes;
            try {
              const facts = await workerCpu.parse(
                item.language,
                source,
                cacheScope,
                exactFile,
              );
              return {
                state: "ok",
                source,
                facts,
                transferred: workerCpu.transferredBytes - before,
              };
            } catch (error) {
              if (
                (error as { code?: string })?.code ===
                "intelligence_budget_exceeded"
              )
                return {
                  state: "parse-capacity",
                  source,
                  transferred: workerCpu.transferredBytes - before,
                };
              return { state: "parse-error", source, error };
            }
          } catch (error) {
            return { state: "error", error };
          }
        }),
      );
      throwIfAborted(signal);
      for (const [slot, outcome] of outcomes.entries()) {
        const index = chunkStart + slot;
        const item = chunk[slot]!;
        const remainingBytes = MAX_REQUEST_BYTES - sourceBytes;
        if (outcome.state === "stat-too-large") {
          budgetPaths.sourceSize.push(displayFor(item));
          continue;
        }
        if (outcome.state === "source-too-large") {
          if (remainingBytes >= MAX_SOURCE_BYTES) {
            budgetPaths.sourceSize.push(displayFor(item));
            continue;
          }
          budgetPaths.sourceBytes.push(
            ...selectedEligible.slice(index).map(displayFor),
          );
          stoppedAt = scanStart + index;
          break;
        }
        if (outcome.state === "error") {
          unreadable.push(displayFor(item));
          continue;
        }
        const sourceByteLength = Buffer.byteLength(outcome.source);
        if (sourceByteLength > remainingBytes) {
          budgetPaths.sourceBytes.push(
            ...selectedEligible.slice(index).map(displayFor),
          );
          stoppedAt = scanStart + index;
          break;
        }
        sourceBytes += sourceByteLength;
        if (outcome.state === "parse-error") {
          unreadable.push(displayFor(item));
          continue;
        }
        if (outcome.state === "parse-capacity") {
          budgetPaths.parsedFacts.push(
            ...selectedEligible.slice(index).map(displayFor),
          );
          stoppedAt = scanStart + index;
          break;
        }
        transferredBytes += outcome.transferred;
        if (transferredBytes > MAX_REQUEST_BYTES) {
          budgetPaths.parsedFacts.push(
            ...selectedEligible.slice(index).map(displayFor),
          );
          stoppedAt = scanStart + index;
          break;
        }
        files.push({
          facts: outcome.facts,
          path: item.path,
          source: outcome.source,
        });
        // The parser node cap also produces incomplete facts.
        if (outcome.facts.partial)
          budgetPaths.parsedFacts.push(displayFor(item));
      }
    }
  } finally {
    for (const extra of extraCpus) extra.close();
  }
  const omittedPaths = {
    scanLimit: limited,
    unreadable,
    unsupported,
    ...budgetPaths,
  };
  const omissions = Object.fromEntries(
    Object.entries(omittedPaths).map(([reason, paths]) => [
      reason,
      paths.length,
    ]),
  ) as ScanOmissions;
  const incomplete =
    limited.length > 0 ||
    unreadable.length > 0 ||
    Object.values(budgetPaths).some((paths) => paths.length > 0);
  const attemptedEnd = stoppedAt ?? scanStart + selectedEligible.length;
  // No continuation without progress in this window: a cursor at scanStart
  // would deterministically re-fail on the same first file.
  const continuation =
    CONTINUATION_TOOLS.has(name) &&
    attemptedEnd > scanStart &&
    attemptedEnd < eligible.length
      ? {
          cursor: encodeScanCursor(
            fingerprint,
            relative(root, eligible[attemptedEnd]!.path),
          ),
        }
      : undefined;
  return {
    files,
    root,
    scan: {
      candidates: selected.length,
      ...(continuation ? { continuation } : {}),
      eligible: eligible.length,
      exhaustive: !incomplete,
      omissions,
      omittedPaths: Object.fromEntries(
        Object.entries(omittedPaths).map(([reason, paths]) => [
          reason,
          paths.slice(0, MAX_OMITTED_PATHS),
        ]),
      ) as ScanCoverage["omittedPaths"],
      omittedPathsTruncated: Object.values(omittedPaths).some(
        (paths) => paths.length > MAX_OMITTED_PATHS,
      ),
      parsed: files.length,
      truncated: incomplete,
    },
  };
}

async function generationFor(
  workspace: WorkspaceHandle | undefined,
): Promise<{ generation: string | null; indexRefreshPending?: true }> {
  if (!workspace) return { generation: null };
  try {
    return await withFreshMutationRead(workspace, async (expected) => {
      const store = await LanceIntelligenceStore.open(workspace.storageDomain, {
        access: "read-only",
      });
      try {
        const latest = await store.latestGeneration(workspace.workspaceId, {
          timeoutMs: 1_000,
        });
        assertPublishedMutationGeneration(expected, latest?.generationId);
        return { generation: latest?.generationId ?? null };
      } finally {
        await store.shutdownCoordinator();
      }
    });
  } catch (error) {
    return (error as { code?: string })?.code === "intelligence_refresh_pending"
      ? { generation: null, indexRefreshPending: true }
      : { generation: null };
  }
}

function emptyScanCoverage(): ScanCoverage {
  return {
    candidates: 0,
    eligible: 0,
    exhaustive: true,
    omissions: {
      scanLimit: 0,
      unreadable: 0,
      unsupported: 0,
      sourceSize: 0,
      sourceBytes: 0,
      parsedFacts: 0,
    },
    omittedPaths: {
      scanLimit: [],
      unreadable: [],
      unsupported: [],
      sourceSize: [],
      sourceBytes: [],
      parsedFacts: [],
    },
    omittedPathsTruncated: false,
    parsed: 0,
    truncated: false,
  };
}

type NativeExecutionState = { scan: ScanCoverage };

function outputOmissions(payload: Record<string, unknown>): number {
  let omitted = 0;
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    const returned = Array.isArray(record.items)
      ? record.items.length
      : Array.isArray(record.files)
        ? record.files.length
        : undefined;
    if (typeof record.total === "number" && returned !== undefined) {
      omitted += Math.max(0, record.total - returned);
      return;
    }
    for (const nested of Object.values(record)) visit(nested);
  };
  visit(payload);
  if (omitted === 0 && payload.truncated === true) return 1;
  return omitted;
}

function compactIdentity(value: string | null | undefined): string | null {
  if (!value) return null;
  return value.slice(value.lastIndexOf(":") + 1, value.lastIndexOf(":") + 11);
}

function compactScan(scan: ScanCoverage) {
  const omitted = Object.values(scan.omissions).reduce(
    (sum, count) => sum + count,
    0,
  );
  return {
    candidates: scan.candidates,
    eligible: scan.eligible,
    exhaustive: scan.exhaustive,
    omitted: omitted === 0 ? 0 : scan.omissions,
    parsed: scan.parsed,
    ...(omitted === 0
      ? {}
      : {
          paths: scan.omittedPaths,
          pathsTruncated: scan.omittedPathsTruncated,
        }),
    truncated: scan.truncated,
  };
}

// `exhaustive` here is page-local: it describes this window only. Following
// the continuation chain to the final page covers the whole scan iff no page
// was output-truncated — guaranteed by suppressing continuation emission
// below when resultOmissions > 0, plus the scan fingerprint on each cursor.
export async function withScopeMetadata(
  payload: Record<string, unknown>,
  scan: ScanCoverage,
  resultOmissions = 0,
): Promise<Record<string, unknown>> {
  const workspace = currentWorkspace();
  const exhaustive =
    scan.exhaustive && resultOmissions === 0 && payload.truncated !== true;
  const truncated =
    scan.truncated || payload.truncated === true || resultOmissions > 0;
  // A cursor resumes at the next file, not the next result: if this page's
  // own output was cut by the result limit, following it would silently drop
  // items lost inside this page, so do not present it as completing the scan.
  const effectiveScan =
    resultOmissions > 0 && scan.continuation
      ? { ...scan, continuation: undefined }
      : scan;
  return {
    ...payload,
    ...(effectiveScan.continuation
      ? { cursor: effectiveScan.continuation.cursor }
      : {}),
    exhaustive,
    ...(await generationFor(workspace)),
    repository: workspace?.repositoryId ?? null,
    revision: workspace?.selectedRevision.revisionId ?? null,
    scan: compactScan(effectiveScan),
    ...(exhaustive
      ? {}
      : {
          suggestedNextCall: effectiveScan.continuation
            ? "Retry with cursor"
            : "Retry with narrower paths, glob, or scan_limit",
        }),
    truncated,
    workspace:
      workspace?.selectionWorkspaceId ?? workspace?.workspaceId ?? null,
  };
}

function compactVisiblePayload(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const visible: Record<string, unknown> = {
    ...payload,
    generation: compactIdentity(payload.generation as string | null),
    repository: compactIdentity(payload.repository as string | null),
    revision: compactIdentity(payload.revision as string | null),
    workspace: compactIdentity(payload.workspace as string | null),
  };
  if (
    visible.truncated === false &&
    typeof visible.total === "number" &&
    Array.isArray(visible.items) &&
    visible.total === visible.items.length
  )
    delete visible.total;
  return visible;
}

async function compilerAliases(
  root: string,
  workspace: WorkspaceHandle | undefined,
  signal: AbortSignal,
  cpu: RequestCpu,
): Promise<CompilerAlias[]> {
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    try {
      const source = await sourceFor(path.join(root, name), workspace, signal);
      if (Buffer.byteLength(source) > MAX_SOURCE_BYTES)
        throw capacityError(
          "Compiler configuration exceeds the parser byte limit",
        );
      const config = await cpu.run<{
        compilerOptions?: {
          baseUrl?: string;
          paths?: Record<string, string[]>;
        };
      }>({ kind: "compiler-config", source });
      const baseUrl = path.posix.normalize(
        config.compilerOptions?.baseUrl?.replaceAll("\\", "/") ?? ".",
      );
      return Object.entries(config.compilerOptions?.paths ?? {})
        .sort(([left], [right]) => left.localeCompare(right))
        .flatMap(([pattern, targets]) => {
          const marker = pattern.indexOf("*");
          if (marker !== pattern.lastIndexOf("*")) return [];
          const hasWildcard = marker >= 0;
          const validTargets = targets.filter((target) => {
            const targetMarker = target.indexOf("*");
            return (
              targetMarker === target.lastIndexOf("*") &&
              (hasWildcard || targetMarker < 0)
            );
          });
          return [
            {
              hasWildcard,
              prefix: marker < 0 ? pattern : pattern.slice(0, marker),
              suffix: marker < 0 ? "" : pattern.slice(marker + 1),
              targets: validTargets.map((target) =>
                path.posix.normalize(path.posix.join(baseUrl, target)),
              ),
            },
          ];
        });
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      if ((error as { code?: string })?.code === "intelligence_budget_exceeded")
        throw error;
      // The workspace does not define compiler aliases in this file.
    }
  }
  return [];
}

const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_ACTIVE_REQUESTS = 4;
const MAX_CANDIDATE_PATHS = 100_000;
let activeRequests = 0;

function capacityError(message: string) {
  return Object.assign(new Error(message), {
    code: "intelligence_budget_exceeded",
    retryable: true,
    suggestedNextCall: "Retry with narrower paths, glob, or scan_limit",
  });
}

type NativeAdmission = (signal: AbortSignal) => Promise<() => void>;

/** Keep the production worker bound while absorbing simultaneous stdio sessions. */
export function createSharedNativeAdmission(): NativeAdmission {
  let running = 0;
  const waiters = new Set<() => void>();
  const release = () => {
    const next = waiters.values().next().value;
    if (next) {
      waiters.delete(next);
      next();
    } else running--;
  };
  return async (signal) => {
    throwIfAborted(signal);
    if (running < MAX_ACTIVE_REQUESTS) {
      running++;
      return release;
    }
    if (waiters.size >= 64)
      throw capacityError("Shared code intelligence request queue is full");
    const pending = Promise.withResolvers<void>();
    const ready = () => pending.resolve();
    const abort = () => {
      if (waiters.delete(ready)) pending.reject(abortError(signal));
    };
    waiters.add(ready);
    signal.addEventListener("abort", abort, { once: true });
    try {
      await pending.promise;
      return release;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  };
}

async function withAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        abort = () => reject(abortError(signal));
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

class RequestCpu {
  #worker?: Worker;
  #packs?: NativeGrammarSet;
  #reuse = false;
  #healthy = true;
  transferredBytes = 0;

  readonly fail = () => {
    this.#healthy = false;
    this.#retire();
  };

  constructor(
    readonly signal: AbortSignal,
    readonly retirements: Promise<void>[] = [],
  ) {
    signal.addEventListener("abort", this.fail, { once: true });
  }

  fork() {
    const extra = new RequestCpu(this.signal, this.retirements);
    extra.#packs = this.#packs;
    return extra;
  }

  #retire() {
    const worker = this.#worker;
    if (!worker) return;
    this.#worker = undefined;
    worker.removeEventListener("error", this.fail);
    const pending = retireWorker(worker);
    this.retirements.push(pending);
    return pending;
  }

  enableReuse() {
    this.#reuse = true;
  }

  async useNativePacks(packs: NativeGrammarSet) {
    await this.#retire();
    throwIfAborted(this.signal);
    this.#packs = packs;
  }

  start(): Worker {
    throwIfAborted(this.signal);
    if (!this.#healthy)
      throw Object.assign(new Error("Code intelligence worker failed"), {
        code: "worker_error",
        retryable: true,
      });
    if (!this.#worker) {
      const workerUrl = new URL(
        "./code-intelligence-worker.ts",
        import.meta.url,
      );
      const spawn = () =>
        this.#packs || isEmbeddedBunExecutable()
          ? createNativeProcessTransport(workerUrl, "code-intelligence")
          : new Worker(workerUrl.href, { type: "module" });
      this.#worker = this.#reuse
        ? acquireWorker(spawn, this.#packs?.identity)
        : spawn();
      this.#worker.addEventListener("error", this.fail);
    }
    return this.#worker;
  }

  async parse(
    languageId: ParserLanguageId,
    source: string,
    cacheScope?: string,
    partialOnBudget = false,
  ): Promise<NativeFile["facts"]> {
    throwIfAborted(this.signal);
    const key =
      cacheScope === undefined
        ? undefined
        : parseCacheKey(
            this.#packs
              ? JSON.stringify([cacheScope, this.#packs.identity])
              : cacheScope,
            languageId,
            source,
          );
    const hit = key === undefined ? undefined : parsedFacts.get(key);
    if (hit) {
      if (hit.transferredBytes > MAX_REQUEST_BYTES - this.transferredBytes)
        throw capacityError("Parsed data exceeds the request byte limit");
      this.transferredBytes += hit.transferredBytes;
      return JSON.parse(hit.payload.toString()) as NativeFile["facts"];
    }
    const before = this.transferredBytes;
    const value = await this.run<NativeFile["facts"]>({
      kind: "parse",
      languageId,
      source,
      ...(partialOnBudget ? { partialOnBudget: true } : {}),
    });
    if (key !== undefined)
      parsedFacts.set(key, value, this.transferredBytes - before);
    return value;
  }

  async run<T>(job: CpuJob): Promise<T> {
    throwIfAborted(this.signal);
    const worker = this.start();
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        worker.removeEventListener("message", message);
        worker.removeEventListener("error", failed);
        this.signal.removeEventListener("abort", aborted);
      };
      const message = (event: MessageEvent<CpuReply>) => {
        cleanup();
        if (event.data.ok) {
          if (job.kind === "parse") this.transferredBytes += event.data.bytes;
          if (this.transferredBytes > MAX_REQUEST_BYTES)
            reject(capacityError("Parsed data exceeds the request byte limit"));
          else resolve(event.data.value as T);
        } else
          reject(
            Object.assign(
              new Error(event.data.error.message),
              event.data.error,
            ),
          );
      };
      const failed = (event: ErrorEvent) => {
        cleanup();
        reject(
          Object.assign(
            new Error(event.message || "Code intelligence worker failed"),
            { code: "worker_error", retryable: true },
          ),
        );
      };
      const aborted = () => {
        cleanup();
        reject(abortError(this.signal));
      };
      worker.addEventListener("message", message);
      worker.addEventListener("error", failed);
      this.signal.addEventListener("abort", aborted, { once: true });
      try {
        const boundedJob =
          job.kind === "parse"
            ? {
                ...job,
                maxReplyBytes: MAX_REQUEST_BYTES - this.transferredBytes,
              }
            : job;
        worker.postMessage(
          this.#packs ? { ...boundedJob, packs: this.#packs } : boundedJob,
        );
      } catch (error) {
        cleanup();
        this.fail();
        reject(error);
      }
    });
  }
  close() {
    this.signal.removeEventListener("abort", this.fail);
    if (!this.#worker) return;
    if (!this.#reuse || !this.#healthy || this.signal.aborted) {
      this.#retire();
      return;
    }
    const worker = this.#worker;
    this.#worker = undefined;
    worker.removeEventListener("error", this.fail);
    const pending = releaseWorker(worker, this.#packs?.identity);
    if (pending) this.retirements.push(pending);
  }
}

async function executeNative(
  name: ToolName,
  input: ToolInput,
  state: NativeExecutionState,
  signal: AbortSignal,
  admission?: NativeAdmission,
) {
  let release: (() => void) | undefined;
  if (admission) release = await admission(signal);
  else {
    if (activeRequests >= MAX_ACTIVE_REQUESTS)
      throw capacityError("Code intelligence request capacity is full");
    activeRequests += 1;
  }
  let cpu: RequestCpu | undefined;
  try {
    throwIfAborted(signal);
    if (name === "run" && input.write)
      throw Object.assign(
        new Error(
          "run write mode is replaced by hash-guarded file_patch with patchStrategy=ast",
        ),
        {
          code: "use_file_patch",
          retryable: true,
          suggestedNextCall: "file_hash then file_patch",
        },
      );
    cpu = new RequestCpu(signal);
    if (name === "squeeze")
      return await cpu.run({
        kind: "compute",
        name,
        input,
        files: [],
        root: "",
        aliases: [],
      });
    return await withAbort(
      (async () => {
        const graphOperation = [
          "deps",
          "reverse_deps",
          "cycles",
          "graph",
          "impact",
        ].includes(name);
        const scanInput =
          graphOperation && (input.file || input.path)
            ? { ...input, file: undefined, path: undefined }
            : input;
        const { files, root, scan } = await loadFiles(
          scanInput,
          signal,
          cpu as RequestCpu,
          name,
        );
        state.scan = scan;
        const aliases = graphOperation
          ? await compilerAliases(
              root,
              currentWorkspace(),
              signal,
              cpu as RequestCpu,
            )
          : [];
        const payload = await (cpu as RequestCpu).run({
          kind: "compute",
          name,
          input,
          files,
          root,
          aliases,
          scanExhaustive: scan.exhaustive,
        });
        const checkoutRoot = currentWorkspace()?.checkoutRoot;
        const replacements = new Map(
          files
            .map(
              (file) =>
                [
                  relative(root, file.path),
                  displayPath(root, file.path, checkoutRoot),
                ] as const,
            )
            .filter(([from, to]) => from !== to),
        );
        return displayResultPaths(payload, replacements);
      })(),
      signal,
    );
  } finally {
    cpu?.close();
    const finish = () => {
      if (release) release();
      else activeRequests -= 1;
    };
    if (cpu?.retirements.length) void Promise.all(cpu.retirements).then(finish);
    else finish();
  }
}

export default function registerNativeCodeIntelligenceTools(
  server: McpServer,
  execute: ConfiguredExecution = localExecution,
  admission?: NativeAdmission,
) {
  const controllers = new Set<AbortController>();
  let closed = false;
  if (typeof server.close === "function") {
    const closeServer = server.close.bind(server);
    server.close = () => {
      closed = true;
      for (const controller of controllers)
        controller.abort(
          Object.assign(new Error("Code intelligence server closed"), {
            code: "aborted",
            retryable: true,
          }),
        );
      return closeServer();
    };
  }
  for (const name of TOOL_NAMES) {
    server.registerTool(
      name,
      {
        annotations: {
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
          readOnlyHint: true,
        },
        description: toolDescription(name),
        inputSchema: schemaFor(name),
        outputSchema: toolOutputSchema,
        title: `Native ${name.replaceAll("_", " ")}`,
      },
      async (input, context) => {
        try {
          if (closed)
            throw Object.assign(new Error("Code intelligence server closed"), {
              code: "aborted",
              retryable: true,
            });
          const controller = new AbortController();
          controllers.add(controller);
          const upstream =
            context.mcpReq?.signal ??
            (context as { signal?: AbortSignal }).signal;
          const abortFromUpstream = () => controller.abort(upstream?.reason);
          if (upstream?.aborted) abortFromUpstream();
          else
            upstream?.addEventListener("abort", abortFromUpstream, {
              once: true,
            });
          const timer = setTimeout(
            () =>
              controller.abort(
                Object.assign(
                  new Error("Code intelligence request timed out"),
                  {
                    code: "timeout",
                    retryable: true,
                    suggestedNextCall:
                      "Retry with narrower paths, glob, or scan_limit",
                  },
                ),
              ),
            input.timeout_ms ?? 30_000,
          );
          const data = await (async () => {
            try {
              return await withAbort(
                execute(
                  input,
                  async () => {
                    const state = { scan: emptyScanCoverage() };
                    const payload = (await executeNative(
                      name,
                      input,
                      state,
                      controller.signal,
                      admission,
                    )) as Record<string, unknown>;
                    return withScopeMetadata(
                      payload,
                      state.scan,
                      outputOmissions(payload),
                    );
                  },
                  context,
                  name,
                ),
                controller.signal,
              );
            } finally {
              controllers.delete(controller);
              if (timer !== undefined) clearTimeout(timer);
              upstream?.removeEventListener("abort", abortFromUpstream);
            }
          })();
          return toolSuccess(data, () =>
            JSON.stringify(compactVisiblePayload(data)),
          );
        } catch (error) {
          return toolFailure(error);
        }
      },
    );
  }
}
