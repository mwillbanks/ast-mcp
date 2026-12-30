import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";

import { currentConfig } from "../config";
import { ParserWorkerPool } from "../intelligence/parser/index.ts";
import {
  currentWorkspace,
  readGitRevisionFile,
} from "../intelligence/workspace/index.ts";
import { InputRequiredSignal } from "./approval";
import { resultPathFor } from "./display-path";
import {
  parseStructuredDocument,
  selectDocumentValues,
} from "./document-inspection";
import { markFailure } from "./failure-origin";
import {
  capabilitySourceLimit,
  type FileCapabilities,
  type FileReadMode,
  inspectCapabilitySnapshot,
  inspectFileCapabilities,
  readWorkingSnapshot,
} from "./file-capabilities";
import { sha256File } from "./hash";
import { compileLineMatcher, MAX_SOURCE_BYTES } from "./match-pattern";
import { PathPolicyError } from "./path-policy";
import { resolveWritablePath } from "./paths";

const FILE_READ_DEFAULT_LINES = [0, 100] as const;
export const FILE_READ_MAX_BATCH = 50;
export const FILE_READ_MAX_BYTES = 1024 * 1024;
export const FILE_READ_MAX_LINES = 1000;

export interface FileReadOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

let sharedParsers: ParserWorkerPool | undefined;

// Workers are unref on spawn, so the shared pool cannot hold the process open.
function parserPool(): ParserWorkerPool {
  sharedParsers ??= new ParserWorkerPool({ minWorkers: 0, maxWorkers: 4 });
  return sharedParsers;
}

async function withReadDeadline<T>(
  options: FileReadOptions,
  operation: (
    signal: AbortSignal,
    parse: ParserWorkerPool["parse"],
  ) => Promise<T>,
): Promise<T> {
  const parsers = parserPool();
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", forwardAbort, { once: true });
  if (options.signal?.aborted) forwardAbort();
  const timer = setTimeout(
    () =>
      controller.abort(
        Object.assign(new Error("File read deadline expired"), {
          code: "timeout",
          retryable: true,
        }),
      ),
    options.timeoutMs ?? 30_000,
  );
  timer.unref?.();
  let onAbort: (() => void) | undefined;
  try {
    controller.signal.throwIfAborted();
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([
      operation(controller.signal, parsers.parse.bind(parsers)),
      aborted,
    ]);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", forwardAbort);
    if (onAbort) controller.signal.removeEventListener("abort", onAbort);
    controller.abort();
  }
}

export interface FileReadRequest {
  filePath: string;
  includeCapabilities?: boolean;
  language?: string;
  lines?: [number, number];
  match?: FileMatchRequest;
  maxBytes?: number;
  mode?: FileReadMode;
  selectors?: string[];
  symbols?: string[];
}

export interface FileMatchRequest {
  pattern: string;
  regex?: boolean;
  caseSensitive?: boolean;
  contextLines?: number;
  maxMatches?: number;
}

export interface FileMatchResult {
  line: number;
  column: number;
  text: string;
}

export interface FileReadResult {
  ast?: unknown;
  capabilities?: FileCapabilities;
  content: string;
  filePath: string;
  hasMore: boolean;
  lines: { requested: [number, number]; returned: number[] };
  matches?: FileMatchResult[];
  requestedMode?: FileReadMode;
  resolvedMode?: Exclude<FileReadMode, "auto">;
  sha256: string;
  size: number;
  truncated: boolean;
}

export interface BatchItemError {
  code?: string;
  details?: unknown;
  message: string;
  retryable?: boolean;
  suggestedNextCall?: string;
}

export type BatchOutcome<T> =
  | { status: "fulfilled"; value: T }
  | { status: "rejected"; error: BatchItemError };

// Keep the throwable out of public results, including their own properties.
const batchOrigins = new WeakMap<BatchItemError, unknown>();
export function batchErrorOrigin(item: BatchItemError) {
  return batchOrigins.has(item) ? batchOrigins.get(item) : item;
}

function batchItemError(error: unknown): BatchItemError {
  const record =
    typeof error === "object" && error !== null
      ? (error as Record<string, unknown>)
      : {};
  const details = record.details ?? record.decision;
  const item = {
    message: error instanceof Error ? error.message : String(error),
    ...(typeof record.code === "string" ? { code: record.code } : {}),
    ...(details !== undefined ? { details } : {}),
    ...(typeof record.retryable === "boolean"
      ? { retryable: record.retryable }
      : {}),
    ...(typeof record.suggestedNextCall === "string"
      ? { suggestedNextCall: record.suggestedNextCall }
      : {}),
  };
  batchOrigins.set(item, error);
  return item;
}

// Approval outcomes carry the elicitation round-trip (InputRequiredSignal)
// or the host's verdict (approval_* errors with details); settling them
// would swallow inputRequests and downgrade denial to a per-item entry.
// PathPolicyError is excluded: it only arises with no approval scope, where
// no elicitation is possible, and stays a settled per-item outcome.
function isApprovalError(error: unknown): boolean {
  if (error instanceof InputRequiredSignal) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return (
    typeof code === "string" &&
    code.startsWith("approval_") &&
    !(error instanceof PathPolicyError)
  );
}

// Per-item failures settle in place; only abort/deadline (signal.aborted)
// and approval errors reject the whole batch.
async function mapConcurrently<Input, Output>(
  inputs: Input[],
  operation: (input: Input) => Promise<Output>,
  signal?: AbortSignal,
): Promise<Array<BatchOutcome<Output>>> {
  const output = new Array<BatchOutcome<Output>>(inputs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, inputs.length) }, async () => {
      while (next < inputs.length) {
        if (signal?.aborted) throw signal.reason;
        const index = next;
        next += 1;
        try {
          output[index] = {
            status: "fulfilled",
            value: await operation(inputs[index] as Input),
          };
        } catch (error) {
          if (signal?.aborted || isApprovalError(error)) throw error;
          output[index] = {
            status: "rejected",
            error: batchItemError(error),
          };
        }
      }
    }),
  );
  return output;
}

function readGuard(
  message: string,
  reason: "line_range_invalid" | "line_limit" | "byte_limit",
) {
  return markFailure(
    Object.assign(new Error(message), {
      code: "execution_failed",
      details: {
        stage: "read",
        reason,
        ...(reason === "byte_limit"
          ? { maxBytes: FILE_READ_MAX_BYTES }
          : { maxLines: FILE_READ_MAX_LINES }),
      },
      retryable: true,
      suggestedNextCall: "file_read",
    }),
    "read.range",
  );
}

function validateLineRange(start: number, end: number) {
  if (!Number.isInteger(start) || start < 0)
    throw readGuard(
      "file_read line start must be a non-negative integer",
      "line_range_invalid",
    );
  if (!Number.isInteger(end) || end <= start)
    throw readGuard(
      "file_read line end must be greater than line start",
      "line_range_invalid",
    );
  if (end - start > FILE_READ_MAX_LINES)
    throw readGuard(
      `file_read line ranges are capped at ${FILE_READ_MAX_LINES} lines`,
      "line_limit",
    );
}

function validateMaxBytes(maxBytes: number) {
  if (
    !Number.isInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > FILE_READ_MAX_BYTES
  )
    throw readGuard(
      `file_read maxBytes must be between 1 and ${FILE_READ_MAX_BYTES}`,
      "byte_limit",
    );
}

function validateRequest(request: FileReadRequest) {
  const [start, end] = request.lines ?? FILE_READ_DEFAULT_LINES;
  const maxBytes = request.maxBytes ?? FILE_READ_MAX_BYTES;
  validateLineRange(start, end);
  validateMaxBytes(maxBytes);
  return { lines: [start, end] as [number, number], maxBytes };
}

class LineRangeCollector {
  private line = 0;
  private moreInChunk = false;
  private done = false;
  private bytesRead = 0;
  private readonly selected: Buffer[] = [];
  private selectedBytes = 0;
  private truncated = false;

  constructor(
    private readonly lines: [number, number],
    private readonly maxBytes: number,
  ) {}

  consume(chunk: Buffer) {
    if (this.done) return;
    this.bytesRead += chunk.length;
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const segmentEnd = newline < 0 ? chunk.length : newline + 1;
      if (this.lineSelected() && this.append(chunk, offset, segmentEnd)) {
        this.done = true;
        return;
      }
      offset = segmentEnd;
      if (newline < 0) return;
      this.line += 1;
      if (this.line >= this.lines[1]) {
        this.moreInChunk = offset < chunk.length;
        this.done = true;
        return;
      }
    }
  }

  result(fileSize: number) {
    const contentBuffer = Buffer.concat(this.selected, this.selectedBytes);
    // Do not turn a partial final code point into a replacement character.
    const decode = (bytes: Buffer) =>
      new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes, {
        stream: this.truncated,
      });
    let content = decode(contentBuffer);
    if (Buffer.byteLength(content) > this.maxBytes) {
      this.truncated = true;
      content = decode(Buffer.from(content).subarray(0, this.maxBytes));
    }
    const returnedLineCount = lineCount(content);
    return {
      content,
      hasMore: this.truncated || this.moreInChunk || this.bytesRead < fileSize,
      lines: {
        requested: this.lines,
        returned: [this.lines[0], this.lines[0] + returnedLineCount],
      },
      truncated: this.truncated,
    };
  }

  private lineSelected() {
    return this.line >= this.lines[0] && this.line < this.lines[1];
  }

  private append(chunk: Buffer, offset: number, segmentEnd: number) {
    const remaining = this.maxBytes - this.selectedBytes;
    const length = segmentEnd - offset;
    if (length > remaining) {
      if (remaining > 0) {
        this.selected.push(
          Buffer.from(chunk.subarray(offset, offset + remaining)),
        );
        this.selectedBytes += remaining;
      }
      this.truncated = true;
      return true;
    }
    if (length > 0) {
      this.selected.push(Buffer.from(chunk.subarray(offset, segmentEnd)));
      this.selectedBytes += length;
    }
    return false;
  }
}

function lineCount(content: string) {
  let count = 0;
  for (
    let newline = content.indexOf("\n");
    newline >= 0;
    newline = content.indexOf("\n", newline + 1)
  )
    count++;
  if (content && !content.endsWith("\n")) count++;
  return count;
}

async function readSnapshot(
  resolved: string,
  signal: AbortSignal,
  historical: boolean,
  retain: number,
  collector?: LineRangeCollector | MatchLineCollector,
) {
  const hash = createHash("sha256");
  if (!historical) {
    const snapshot = await readWorkingSnapshot(
      resolved,
      retain,
      signal,
      (chunk) => {
        hash.update(chunk);
        collector?.consume(chunk);
      },
    );
    return { ...snapshot, sha256: hash.digest("hex") };
  }
  let size = 0;
  let retained = Buffer.alloc(0);
  const consume = async (view: Uint8Array, sinkSignal: AbortSignal) => {
    sinkSignal.throwIfAborted();
    const chunk = Buffer.from(view.buffer, view.byteOffset, view.byteLength);
    hash.update(chunk);
    if (size < retain) {
      const end = Math.min(size + chunk.length, retain);
      if (end > retained.length) {
        const grown = Buffer.allocUnsafe(
          Math.min(retain, Math.max(end, retained.length * 2)),
        );
        retained.copy(grown);
        retained = grown;
      }
      chunk.copy(retained, size, 0, end - size);
    }
    collector?.consume(chunk);
    size += chunk.length;
  };
  await streamRevisionBytes(resolved, signal, consume);
  signal.throwIfAborted();
  const bytes = retained.subarray(0, Math.min(size, retain));
  return {
    bytes,
    size,
    binary: bytes.subarray(0, 8192).includes(0),
    sha256: hash.digest("hex"),
  };
}

interface CompiledMatch {
  contextLines: number;
  maxMatches?: number;
  literalWidth?: number;
  iterateMatches(line: string): Iterable<number>;
}

function compileMatch(match: FileMatchRequest): CompiledMatch {
  if (!match.pattern)
    throw new Error("file_read match pattern must be a non-empty string");
  const contextLines = match.contextLines ?? 0;
  if (
    !Number.isInteger(contextLines) ||
    contextLines < 0 ||
    contextLines > FILE_READ_MAX_LINES
  )
    throw readGuard(
      `file_read match contextLines must be between 0 and ${FILE_READ_MAX_LINES}`,
      "line_limit",
    );
  if (
    match.maxMatches !== undefined &&
    (!Number.isInteger(match.maxMatches) || match.maxMatches < 1)
  )
    throw new Error("file_read match maxMatches must be a positive integer");
  const matcher = compileLineMatcher({
    pattern: match.pattern,
    regex: match.regex,
    caseSensitive: match.caseSensitive,
  });
  return {
    contextLines,
    maxMatches: match.maxMatches,
    literalWidth: match.regex ? undefined : match.pattern.length,
    iterateMatches: matcher.iterateMatches,
  };
}

// Per-match serialized overhead, mirroring text_search's item charge:
// each match also contributes its line/column/text JSON framing.
const MATCH_RESULT_OVERHEAD_BYTES = 64;

class MatchLineCollector {
  private readonly decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  private pending = "";
  private pendingBytes = 0;
  private openLine = false;
  private line0 = 0;
  private readonly emittedLines: string[] = [];
  private readonly emittedLineNumbers: number[] = [];
  private outputBytes = 0;
  private readonly matches: FileMatchResult[] = [];
  private readonly ring: { line0: number; raw: string; bytes: number }[] = [];
  private ringBytes = 0;
  private droppedThrough = -1;
  private postContextRemaining = 0;
  private truncated = false;

  constructor(
    private readonly plan: CompiledMatch,
    private readonly bounds: [number, number],
    private readonly requestedLines: [number, number] | undefined,
    private readonly maxBytes: number,
  ) {}

  consume(chunk: Buffer) {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline + 1;
      this.openLine = newline < 0;
      if (
        !this.truncated &&
        this.line0 >= this.bounds[0] &&
        this.line0 < this.bounds[1]
      ) {
        this.append(
          this.decoder.decode(chunk.subarray(offset, end), {
            stream: this.openLine,
          }),
          !this.openLine,
        );
      }
      if (!this.openLine) this.line0++;
      offset = end;
    }
  }

  result() {
    if (this.openLine) {
      if (
        !this.truncated &&
        this.line0 >= this.bounds[0] &&
        this.line0 < this.bounds[1]
      )
        this.append(this.decoder.decode(), true);
      this.line0++;
    }
    return {
      content: this.emittedLines.join(""),
      hasMore: this.truncated || this.line0 > this.bounds[1],
      lines: {
        requested: this.requestedLines ?? ([0, this.line0] as [number, number]),
        returned: this.emittedLineNumbers,
      },
      matches: this.matches,
      truncated: this.truncated,
    };
  }

  private append(part: string, complete: boolean) {
    this.pendingBytes += Buffer.byteLength(part);
    if (!this.plan.literalWidth && this.pendingBytes > MAX_SOURCE_BYTES) {
      // Reserve a possible split CRLF, but count a lone CR at EOF.
      const lf = part.endsWith("\n") ? 1 : 0;
      const last = part.length > lf ? part.at(-1 - lf) : this.pending.at(-1);
      const cr = (lf || !complete) && last === "\r" ? 1 : 0;
      if (this.pendingBytes - lf - cr > MAX_SOURCE_BYTES) {
        this.pending = "";
        this.truncated = true;
        return;
      }
    }
    this.pending += part;
    // A regex needs a whole logical line. An oversized literal line cannot
    // be emitted, so only its hit status and a boundary overlap matter.
    const width = this.plan.literalWidth;
    if (width && this.pendingBytes > this.maxBytes - this.outputBytes) {
      const probe = complete
        ? this.pending.replace(/\r?\n$/, "")
        : this.pending.endsWith("\r")
          ? this.pending.slice(0, -1)
          : this.pending;
      if (
        this.postContextRemaining ||
        !this.plan.iterateMatches(probe)[Symbol.iterator]().next().done
      )
        this.truncated = true;
      // No older context can bridge a missing line.
      this.ring.length = 0;
      this.ringBytes = 0;
      this.droppedThrough = this.line0;
      this.pending = complete ? "" : this.pending.slice(-width);
    } else if (complete) {
      this.processLine(this.pending, this.pendingBytes);
      this.pending = "";
    }
    if (complete) this.pendingBytes = 0;
  }

  private processLine(raw: string, bytes: number) {
    const text = raw.replace(/\r?\n$/, "");
    const entry = { line0: this.line0, raw, bytes };
    let matched = false;
    const charge = Buffer.byteLength(text) + MATCH_RESULT_OVERHEAD_BYTES;
    for (const index of this.plan.iterateMatches(text)) {
      if (this.matches.length >= (this.plan.maxMatches ?? Infinity)) {
        this.truncated = true;
        return;
      }
      if (!matched) {
        if (
          this.droppedThrough >= 0 &&
          this.line0 - this.droppedThrough <= this.plan.contextLines
        ) {
          this.truncated = true;
          return;
        }
        for (const before of this.ring) if (!this.emit(before)) return;
        this.ring.length = 0;
        this.ringBytes = 0;
        if (!this.emit(entry)) return;
        matched = true;
        this.postContextRemaining = this.plan.contextLines;
      }
      if (charge > this.maxBytes - this.outputBytes) {
        this.truncated = true;
        return;
      }
      this.outputBytes += charge;
      this.matches.push({ line: this.line0 + 1, column: index + 1, text });
    }
    if (matched) return;
    if (this.postContextRemaining > 0) {
      this.emit(entry);
      this.postContextRemaining--;
    } else if (this.plan.contextLines) {
      this.ring.push(entry);
      this.ringBytes += bytes;
      while (
        this.ring.length > this.plan.contextLines ||
        this.ringBytes > this.maxBytes - this.outputBytes
      ) {
        const dropped = this.ring.shift()!;
        this.ringBytes -= dropped.bytes;
        this.droppedThrough = Math.max(this.droppedThrough, dropped.line0);
      }
    }
  }

  private emit(entry: { line0: number; raw: string; bytes: number }) {
    if (entry.bytes > this.maxBytes - this.outputBytes) {
      this.truncated = true;
      return false;
    }
    this.emittedLines.push(entry.raw);
    this.emittedLineNumbers.push(entry.line0);
    this.outputBytes += entry.bytes;
    return true;
  }
}

/**
 * Commit only after Git succeeds. Do not retain borrowed views; after async
 * work check the sink signal, which also includes Git's own deadline.
 */
export async function streamRevisionBytes(
  resolved: string,
  signal: AbortSignal,
  consume: (bytes: Uint8Array, sinkSignal: AbortSignal) => Promise<void>,
): Promise<void> {
  signal.throwIfAborted();
  const workspace = currentWorkspace();
  if (!workspace) throw new Error("workspace_context_required");
  await readGitRevisionFile(
    workspace.git,
    workspace.selectedRevision,
    resolved,
    signal,
    undefined,
    consume,
  );
}

export async function readWorkspaceRevisionBytes(
  resolved: string,
  signal?: AbortSignal,
  maxBytes?: number,
): Promise<Uint8Array | undefined> {
  signal?.throwIfAborted();
  const workspace = currentWorkspace();
  if (!workspace || workspace.selectedRevision.selector.kind === "working")
    return undefined;
  return readGitRevisionFile(
    workspace.git,
    workspace.selectedRevision,
    resolved,
    signal,
    maxBytes,
  );
}

async function hashFileSafely(filePath: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const resolved = await resolveWritablePath(filePath, "read");
  signal.throwIfAborted();
  const workspace = currentWorkspace();
  if (workspace && workspace.selectedRevision.selector.kind !== "working") {
    const hash = createHash("sha256");
    let size = 0;
    await streamRevisionBytes(resolved, signal, async (bytes) => {
      hash.update(bytes);
      size += bytes.length;
    });
    return {
      filePath: resultPathFor(resolved),
      sha256: hash.digest("hex"),
      size,
    };
  }
  const metadata = await stat(resolved);
  if (!metadata.isFile()) throw new Error(`Not a regular file: ${filePath}`);
  return {
    filePath: resultPathFor(resolved),
    sha256: await sha256File(resolved, signal),
    size: metadata.size,
  };
}

export async function inspectWorkspaceFileCapabilitiesSafely(
  filePaths: string[],
  options: FileReadOptions = {},
) {
  return withReadDeadline(options, (signal, parse) =>
    mapConcurrently(
      filePaths,
      async (filePath) => {
        signal.throwIfAborted();
        const resolved = await resolveWritablePath(filePath, "read");
        signal.throwIfAborted();
        const workspace = currentWorkspace();
        const historical =
          workspace && workspace.selectedRevision.selector.kind !== "working"
            ? await readSnapshot(
                resolved,
                signal,
                true,
                capabilitySourceLimit(resolved, undefined, true),
              )
            : undefined;
        const capabilities = historical
          ? await historicalCapabilities(
              resolved,
              historical.bytes,
              undefined,
              historical.size,
            )
          : await inspectFileCapabilities(resolved, undefined, signal, parse);
        return { ...capabilities, filePath: resultPathFor(resolved) };
      },
      signal,
    ),
  );
}

export async function hashFilesSafely(
  filePaths: string[],
  options: FileReadOptions = {},
) {
  if (filePaths.length < 1 || filePaths.length > FILE_READ_MAX_BATCH)
    throw new Error(
      `file_hash requires between 1 and ${FILE_READ_MAX_BATCH} paths`,
    );
  return withReadDeadline(options, (signal) =>
    mapConcurrently(
      filePaths,
      (filePath) => hashFileSafely(filePath, signal),
      signal,
    ),
  );
}

function resolveReadMode(
  requestedMode: FileReadMode,
  capabilities: FileCapabilities,
): Exclude<FileReadMode, "auto"> {
  if (requestedMode !== "auto") return requestedMode;
  return capabilities.effective.read.includes("ast") ? "ast" : "text";
}

function assertReadMode(
  resolved: string,
  requestedMode: FileReadMode,
  resolvedMode: Exclude<FileReadMode, "auto">,
  capabilities: FileCapabilities,
): void {
  if (capabilities.effective.read.includes(resolvedMode)) return;
  throw Object.assign(
    new Error(
      `file_read mode '${resolvedMode}' is unavailable for ${resolved}; available modes: ${capabilities.effective.read.join(", ") || "none"}`,
    ),
    {
      code: "read_mode_unavailable",
      details: { capabilities, requestedMode, resolvedMode },
      retryable: true,
      suggestedNextCall: "file_capabilities",
    },
  );
}

// Lean explicit-text reads skip capability inspection, but the
// configured read-mode gate still applies.
function assertTextModeEnabled(
  resolved: string,
  modes: Array<"ast" | "text">,
): void {
  if (modes.includes("text")) return;
  throw Object.assign(
    new Error(
      `file_read mode 'text' is unavailable for ${resolved}; available modes: ${modes.join(", ") || "none"}`,
    ),
    {
      code: "read_mode_unavailable",
      details: {
        availableModes: modes,
        requestedMode: "text",
        resolvedMode: "text",
      },
      retryable: true,
      suggestedNextCall: "file_capabilities",
    },
  );
}

function readDocumentAst(
  resolved: string,
  size: number,
  selectors: string[] | undefined,
  source: string,
): unknown {
  if (size > FILE_READ_MAX_BYTES)
    throw markFailure(
      Object.assign(
        new Error(
          `Structured document exceeds the ${FILE_READ_MAX_BYTES}-byte inspection limit; use bounded text mode`,
        ),
        {
          code: "document_source_too_large",
          details: {
            stage: "read",
            reason: "byte_limit",
            maxBytes: FILE_READ_MAX_BYTES,
          },
          retryable: true,
          suggestedNextCall: "file_read",
        },
      ),
      "read.range",
    );

  return {
    schema: "ast-mcp.document-read.v1",
    values: selectDocumentValues(
      resolved,
      source,
      selectors?.length ? selectors : [""],
    ),
  };
}

function readSourceAst(
  symbols: string[] | undefined,
  source: string,
  facts: Awaited<ReturnType<typeof inspectCapabilitySnapshot>>["facts"],
): unknown {
  if (!facts)
    throw Object.assign(new Error("Source AST language is unavailable"), {
      code: "ast_capability_unavailable",
      retryable: true,
      suggestedNextCall: "file_capabilities",
    });
  const requested = new Set(symbols ?? []);
  const selected = symbols?.length
    ? facts.symbols.filter(
        (symbol) =>
          requested.has(symbol.name) || requested.has(symbol.qualifiedName),
      )
    : facts.symbols;
  return {
    diagnostics: facts.diagnostics,
    imports: facts.imports,
    language: facts.languageId,
    partial: facts.partial,
    schema: "ast-mcp.source-read.v1",
    symbols: selected.map((symbol) => ({
      ...symbol,
      source: source.slice(
        symbol.range.startCoordinate.utf16Offset,
        symbol.range.endCoordinate.utf16Offset,
      ),
    })),
    unmatched: [...requested].filter(
      (name) =>
        !selected.some(
          (symbol) => symbol.name === name || symbol.qualifiedName === name,
        ),
    ),
  };
}

export async function historicalCapabilities(
  resolved: string,
  bytes: Uint8Array,
  languageOverride?: string,
  size = bytes.byteLength,
): Promise<FileCapabilities> {
  const config = await currentConfig();
  const source = Buffer.from(bytes);
  const binary = source.subarray(0, 8192).includes(0);
  const extension = path.extname(resolved).toLowerCase();
  const document = [".json", ".jsonc", ".toml", ".yaml", ".yml"].includes(
    extension,
  );
  let parseStatus: FileCapabilities["parseStatus"] = "unsupported";
  if (document && !binary && size <= FILE_READ_MAX_BYTES) {
    try {
      parseStructuredDocument(resolved, source.toString("utf8"));
      parseStatus = "parseable";
    } catch {
      parseStatus = "invalid";
    }
  }
  const intrinsicRead: Array<"ast" | "text"> = [];
  if (document && parseStatus === "parseable") intrinsicRead.push("ast");
  if (!binary) intrinsicRead.push("text");
  return {
    effective: {
      aiderMatchers: config.files.patch.aiderMatchers,
      patch: [],
      read: intrinsicRead.filter((mode) =>
        config.files.read.modes.includes(mode),
      ),
    },
    filePath: resolved,
    generation: config.generation,
    intrinsic: { patch: [], read: intrinsicRead, search: [] },
    kind: binary
      ? "binary"
      : document
        ? "document"
        : languageOverride
          ? "source"
          : "text",
    language: languageOverride,
    parseErrorCount: document
      ? parseStatus === "parseable"
        ? 0
        : 1
      : undefined,
    parseStatus,
    size,
  };
}

async function readFileWithSignal(
  request: FileReadRequest,
  signal: AbortSignal,
  parse: ParserWorkerPool["parse"],
): Promise<FileReadResult> {
  signal.throwIfAborted();
  if (request.match && request.mode === "ast")
    throw Object.assign(
      new Error(
        "match-lines reads are text reads; omit mode or use mode:'text'",
      ),
      {
        code: "invalid_request",
        retryable: false,
        suggestedNextCall: "file_read with mode:'text' and match",
      },
    );
  const matchPlan = request.match ? compileMatch(request.match) : undefined;
  const resolved = await resolveWritablePath(request.filePath, "read");
  signal.throwIfAborted();
  const requestedMode = request.mode ?? "auto";
  const includeCapabilities = request.includeCapabilities ?? false;
  const inspect =
    includeCapabilities || (requestedMode !== "text" && !matchPlan);
  if (!inspect)
    assertTextModeEnabled(resolved, (await currentConfig()).files.read.modes);
  const { lines, maxBytes } = validateRequest(request);
  const collector = matchPlan
    ? new MatchLineCollector(
        matchPlan,
        request.lines ?? [0, Infinity],
        request.lines,
        maxBytes,
      )
    : new LineRangeCollector(lines, maxBytes);
  const workspace = currentWorkspace();
  const historical = Boolean(
    workspace && workspace.selectedRevision.selector.kind !== "working",
  );
  const snapshot = await readSnapshot(
    resolved,
    signal,
    historical,
    inspect ? capabilitySourceLimit(resolved, request.language, historical) : 0,
    collector,
  );
  const { size, bytes, sha256 } = snapshot;
  const inspection = !inspect
    ? undefined
    : historical
      ? {
          capabilities: await historicalCapabilities(
            resolved,
            bytes,
            request.language,
            size,
          ),
          facts: undefined,
        }
      : await inspectCapabilitySnapshot(
          resolved,
          request.language,
          snapshot,
          signal,
          parse,
        );
  signal.throwIfAborted();
  const capabilities = inspection?.capabilities;
  const filePath = resultPathFor(resolved);
  const emitCapabilities = capabilities
    ? { ...capabilities, filePath }
    : undefined;
  if (
    requestedMode === "ast" &&
    capabilities?.kind === "document" &&
    size > FILE_READ_MAX_BYTES
  )
    readDocumentAst(resolved, size, request.selectors, "");
  const resolvedMode =
    matchPlan || !capabilities
      ? "text"
      : resolveReadMode(requestedMode, capabilities);
  if (emitCapabilities)
    assertReadMode(resolved, requestedMode, resolvedMode, emitCapabilities);
  const common = {
    ...(includeCapabilities && emitCapabilities
      ? { capabilities: emitCapabilities }
      : {}),
    filePath,
    requestedMode,
    resolvedMode,
    sha256,
    size,
  };
  if (resolvedMode === "ast" && capabilities) {
    const source = bytes.toString("utf8");
    const ast =
      capabilities.kind === "document"
        ? readDocumentAst(resolved, size, request.selectors, source)
        : readSourceAst(request.symbols, source, inspection?.facts);
    return {
      ...common,
      ast,
      content: JSON.stringify(ast),
      hasMore: false,
      lines: { requested: [0, 0], returned: [0, 0] },
      truncated: false,
    };
  }
  return { ...common, ...collector.result(size) };
}

export async function readFileSafely(
  request: FileReadRequest,
  options: FileReadOptions = {},
): Promise<FileReadResult> {
  return withReadDeadline(options, (signal, parse) =>
    readFileWithSignal(request, signal, parse),
  );
}

export async function readFilesSafely(
  requests: FileReadRequest[],
  options: FileReadOptions = {},
): Promise<Array<BatchOutcome<FileReadResult>>> {
  if (requests.length < 1 || requests.length > FILE_READ_MAX_BATCH)
    throw new Error(
      `file_read requires between 1 and ${FILE_READ_MAX_BATCH} files`,
    );
  return withReadDeadline(options, (signal, parse) =>
    mapConcurrently(
      requests,
      (request) => readFileWithSignal(request, signal, parse),
      signal,
    ),
  );
}
