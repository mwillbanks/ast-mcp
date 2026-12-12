import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { currentConfig } from "../config";
import {
  type ParserLanguageId,
  ParserWorkerPool,
} from "../intelligence/parser/index.ts";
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
import {
  type FileCapabilities,
  type FileReadMode,
  inspectFileCapabilities,
} from "./file-capabilities";
import { FILE_HASH_CHUNK_BYTES, sha256, sha256File } from "./hash";
import { compileLineMatcher } from "./match-pattern";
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

function batchItemError(error: unknown): BatchItemError {
  const record =
    typeof error === "object" && error !== null
      ? (error as Record<string, unknown>)
      : {};
  const details = record.details ?? record.decision;
  return {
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

function validateLineRange(start: number, end: number) {
  if (!Number.isInteger(start) || start < 0)
    throw new Error("file_read line start must be a non-negative integer");
  if (!Number.isInteger(end) || end <= start)
    throw new Error("file_read line end must be greater than line start");
  if (end - start > FILE_READ_MAX_LINES)
    throw new Error(
      `file_read line ranges are capped at ${FILE_READ_MAX_LINES} lines`,
    );
}

function validateMaxBytes(maxBytes: number) {
  if (
    !Number.isInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > FILE_READ_MAX_BYTES
  )
    throw new Error(
      `file_read maxBytes must be between 1 and ${FILE_READ_MAX_BYTES}`,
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
  private readonly selected: Buffer[] = [];
  private selectedBytes = 0;
  private truncated = false;

  constructor(
    private readonly lines: [number, number],
    private readonly maxBytes: number,
  ) {}

  consume(chunk: Buffer) {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const segmentEnd = newline < 0 ? chunk.length : newline + 1;
      if (this.lineSelected() && this.append(chunk, offset, segmentEnd)) {
        this.moreInChunk = true;
        return true;
      }
      offset = segmentEnd;
      if (newline < 0) return false;
      this.line += 1;
      if (this.line >= this.lines[1]) {
        this.moreInChunk = offset < chunk.length;
        return true;
      }
    }
    return false;
  }

  result(fileSize: number, bytesRead: number) {
    const contentBuffer = Buffer.concat(this.selected, this.selectedBytes);
    const returnedLineCount = bufferLineCount(contentBuffer);
    return {
      content: contentBuffer.toString("utf8"),
      hasMore: this.truncated || this.moreInChunk || bytesRead < fileSize,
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
        this.selected.push(chunk.subarray(offset, offset + remaining));
        this.selectedBytes += remaining;
      }
      this.truncated = true;
      return true;
    }
    if (length > 0) {
      this.selected.push(chunk.subarray(offset, segmentEnd));
      this.selectedBytes += length;
    }
    return false;
  }
}

function bufferLineCount(content: Buffer) {
  let count = 0;
  for (
    let newline = content.indexOf(10);
    newline >= 0;
    newline = content.indexOf(10, newline + 1)
  )
    count += 1;
  if (content.length > 0 && content.at(-1) !== 10) count += 1;
  return count;
}

async function readLineRange(
  filePath: string,
  fileSize: number,
  lines: [number, number],
  maxBytes: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const collector = new LineRangeCollector(lines, maxBytes);
  const hash = createHash("sha256");
  const stream = createReadStream(filePath, {
    highWaterMark: FILE_HASH_CHUNK_BYTES,
    signal,
  });
  let collecting = true;
  let rangeBytesRead = 0;
  try {
    for await (const raw of stream) {
      signal.throwIfAborted();
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      hash.update(chunk);
      if (collecting) {
        rangeBytesRead += chunk.length;
        if (collector.consume(chunk)) collecting = false;
      }
    }
    signal.throwIfAborted();
    return {
      ...collector.result(fileSize, rangeBytesRead),
      sha256: hash.digest("hex"),
    };
  } finally {
    stream.destroy();
  }
}

interface CompiledMatch {
  contextLines: number;
  maxMatches?: number;
  find(text: string): number[];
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
    throw new Error(
      `file_read match contextLines must be between 0 and ${FILE_READ_MAX_LINES}`,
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
    find(text) {
      return matcher.find(text);
    },
  };
}

// Per-match serialized overhead, mirroring text_search's item charge:
// each match also contributes its line/column/text JSON framing.
const MATCH_RESULT_OVERHEAD_BYTES = 64;

class MatchLineCollector {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private line0 = 0;
  private readonly emittedLines: string[] = [];
  private readonly emittedLineNumbers: number[] = [];
  // Charged for emitted content lines and for each recorded match's text
  // plus fixed per-match overhead, so serialized matches cannot expand
  // output beyond maxBytes.
  private outputBytes = 0;
  private readonly matches: FileMatchResult[] = [];
  private readonly ringBuffer: Array<
    { line0: number; raw: string } | undefined
  >;
  private ringStart = 0;
  private ringCount = 0;
  private lastEmittedLine0 = -1;
  private postContextRemaining = 0;
  private stopped = false;
  private truncated = false;

  constructor(
    private readonly plan: CompiledMatch,
    private readonly bounds: [number, number],
    private readonly requestedLines: [number, number] | undefined,
    private readonly maxBytes: number,
  ) {
    this.ringBuffer = plan.contextLines > 0 ? new Array(plan.contextLines) : [];
  }

  consume(chunk: Buffer) {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const segmentEnd = newline < 0 ? chunk.length : newline + 1;
      this.pending.push(chunk.subarray(offset, segmentEnd));
      this.pendingBytes += segmentEnd - offset;
      offset = segmentEnd;
      if (newline < 0) return;
      const raw = Buffer.concat(this.pending, this.pendingBytes).toString(
        "utf8",
      );
      this.pending.length = 0;
      this.pendingBytes = 0;
      this.processLine(raw);
    }
  }

  result() {
    if (this.pendingBytes > 0) {
      const raw = Buffer.concat(this.pending, this.pendingBytes).toString(
        "utf8",
      );
      this.pending.length = 0;
      this.pendingBytes = 0;
      this.processLine(raw);
    }
    const totalLines = this.line0;
    return {
      content: this.emittedLines.join(""),
      hasMore:
        this.truncated ||
        (Number.isFinite(this.bounds[1]) && totalLines > this.bounds[1]),
      lines: {
        requested: this.requestedLines ?? ([0, totalLines] as [number, number]),
        returned: this.emittedLineNumbers,
      },
      matches: this.matches,
      truncated: this.truncated,
    };
  }

  private processLine(raw: string) {
    const current = this.line0;
    this.line0 += 1;
    if (this.stopped || current < this.bounds[0] || current >= this.bounds[1])
      return;
    const text = raw.replace(/\r?\n$/, "");
    const hits = this.plan.find(text);
    if (hits.length) {
      if (
        this.plan.maxMatches !== undefined &&
        this.matches.length >= this.plan.maxMatches
      ) {
        this.truncated = true;
        this.stopped = true;
        return;
      }
      for (let ringIndex = 0; ringIndex < this.ringCount; ringIndex += 1) {
        const entry = this.ringBuffer[
          (this.ringStart + ringIndex) % this.plan.contextLines
        ] as { line0: number; raw: string };
        if (entry.line0 > this.lastEmittedLine0 && !this.emit(entry)) return;
      }
      this.ringCount = 0;
      this.ringStart = 0;
      if (!this.emit({ line0: current, raw })) return;
      const charge =
        Buffer.byteLength(text, "utf8") + MATCH_RESULT_OVERHEAD_BYTES;
      for (const index of hits) {
        if (
          this.plan.maxMatches !== undefined &&
          this.matches.length >= this.plan.maxMatches
        ) {
          this.truncated = true;
          this.stopped = true;
          break;
        }
        if (charge > this.maxBytes - this.outputBytes) {
          this.truncated = true;
          this.stopped = true;
          break;
        }
        this.outputBytes += charge;
        this.matches.push({ line: current + 1, column: index + 1, text });
      }
      if (this.stopped) return;
      this.postContextRemaining = this.plan.contextLines;
      return;
    }
    if (this.postContextRemaining > 0) {
      if (!this.emit({ line0: current, raw })) return;
      this.postContextRemaining -= 1;
      return;
    }
    if (this.plan.contextLines > 0) {
      const capacity = this.plan.contextLines;
      if (this.ringCount < capacity) {
        this.ringBuffer[(this.ringStart + this.ringCount) % capacity] = {
          line0: current,
          raw,
        };
        this.ringCount += 1;
      } else {
        this.ringBuffer[this.ringStart] = { line0: current, raw };
        this.ringStart = (this.ringStart + 1) % capacity;
      }
    }
  }

  private emit(entry: { line0: number; raw: string }) {
    const bytes = Buffer.byteLength(entry.raw, "utf8");
    if (bytes > this.maxBytes - this.outputBytes) {
      this.truncated = true;
      this.stopped = true;
      return false;
    }
    this.emittedLines.push(entry.raw);
    this.emittedLineNumbers.push(entry.line0);
    this.outputBytes += bytes;
    this.lastEmittedLine0 = entry.line0;
    return true;
  }
}

async function readMatchRange(
  filePath: string,
  plan: CompiledMatch,
  bounds: [number, number],
  requestedLines: [number, number] | undefined,
  maxBytes: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const collector = new MatchLineCollector(
    plan,
    bounds,
    requestedLines,
    maxBytes,
  );
  const hash = createHash("sha256");
  const stream = createReadStream(filePath, {
    highWaterMark: FILE_HASH_CHUNK_BYTES,
    signal,
  });
  try {
    for await (const raw of stream) {
      signal.throwIfAborted();
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      hash.update(chunk);
      collector.consume(chunk);
    }
    signal.throwIfAborted();
    return { ...collector.result(), sha256: hash.digest("hex") };
  } finally {
    stream.destroy();
  }
}

export async function readWorkspaceRevisionBytes(
  resolved: string,
  signal?: AbortSignal,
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
  );
}

async function hashFileSafely(filePath: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const resolved = await resolveWritablePath(filePath, "read");
  signal.throwIfAborted();
  const bytes = await readWorkspaceRevisionBytes(resolved, signal);
  if (bytes)
    return {
      filePath: resultPathFor(resolved),
      sha256: sha256(bytes),
      size: bytes.byteLength,
    };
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
        const historical = await readWorkspaceRevisionBytes(resolved, signal);
        signal.throwIfAborted();
        const capabilities = historical
          ? await historicalCapabilities(resolved, historical)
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

async function readDocumentAst(
  resolved: string,
  size: number,
  selectors: string[] | undefined,
  historicalSource?: string,
): Promise<unknown> {
  if (size > FILE_READ_MAX_BYTES)
    throw Object.assign(
      new Error(
        `Structured document exceeds the ${FILE_READ_MAX_BYTES}-byte inspection limit; use bounded text mode`,
      ),
      {
        code: "document_source_too_large",
        retryable: true,
        suggestedNextCall: "file_read",
      },
    );
  const source = historicalSource ?? (await Bun.file(resolved).text());
  return {
    schema: "ast-mcp.document-read.v1",
    values: selectDocumentValues(
      resolved,
      source,
      selectors?.length ? selectors : [""],
    ),
  };
}

async function readSourceAst(
  resolved: string,
  symbols: string[] | undefined,
  language: string,
  source: string,
  signal: AbortSignal,
  parse: ParserWorkerPool["parse"],
): Promise<unknown> {
  const facts = await parse(
    {
      languageId: language as ParserLanguageId,
      source,
    },
    { signal },
  );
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

async function readAst(
  request: FileReadRequest,
  resolved: string,
  size: number,
  capabilities: FileCapabilities,
  historicalSource: string,
  signal: AbortSignal,
  parse: ParserWorkerPool["parse"],
): Promise<unknown> {
  if (capabilities.kind === "document")
    return readDocumentAst(resolved, size, request.selectors, historicalSource);
  if (!capabilities.language)
    throw Object.assign(new Error("Source AST language is unavailable"), {
      code: "ast_capability_unavailable",
      retryable: true,
      suggestedNextCall: "file_capabilities",
    });
  return readSourceAst(
    resolved,
    request.symbols,
    capabilities.language,
    historicalSource,
    signal,
    parse,
  );
}

export async function historicalCapabilities(
  resolved: string,
  bytes: Uint8Array,
  languageOverride?: string,
): Promise<FileCapabilities> {
  const config = await currentConfig();
  const source = Buffer.from(bytes);
  const binary = source.subarray(0, 8192).includes(0);
  const extension = path.extname(resolved).toLowerCase();
  const document = [".json", ".jsonc", ".toml", ".yaml", ".yml"].includes(
    extension,
  );
  let parseStatus: FileCapabilities["parseStatus"] = "unsupported";
  if (document && !binary && bytes.byteLength <= FILE_READ_MAX_BYTES) {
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
    size: bytes.byteLength,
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
  const historical = await readWorkspaceRevisionBytes(resolved, signal);
  const historicalBytes = historical ? Buffer.from(historical) : undefined;
  const metadata = historicalBytes ? undefined : await stat(resolved);
  if (metadata && !metadata.isFile())
    throw new Error(`Not a regular file: ${request.filePath}`);
  const size = historicalBytes?.byteLength ?? Number(metadata?.size ?? 0);
  const requestedMode = request.mode ?? "auto";
  const includeCapabilities = request.includeCapabilities ?? false;
  const capabilities =
    (requestedMode === "text" || matchPlan) && !includeCapabilities
      ? undefined
      : historicalBytes
        ? await historicalCapabilities(
            resolved,
            historicalBytes,
            request.language,
          )
        : await inspectFileCapabilities(
            resolved,
            request.language,
            signal,
            parse,
          );
  signal.throwIfAborted();
  const displayFilePath = resultPathFor(resolved);
  const emitCapabilities = capabilities
    ? { ...capabilities, filePath: displayFilePath }
    : undefined;
  if (
    capabilities &&
    !matchPlan &&
    requestedMode === "ast" &&
    capabilities.kind === "document" &&
    size > FILE_READ_MAX_BYTES
  )
    await readDocumentAst(resolved, size, request.selectors, "");
  const resolvedMode = matchPlan
    ? "text"
    : capabilities
      ? resolveReadMode(requestedMode, capabilities)
      : "text";
  if (capabilities)
    assertReadMode(
      resolved,
      requestedMode,
      resolvedMode,
      emitCapabilities ?? capabilities,
    );
  else
    assertTextModeEnabled(resolved, (await currentConfig()).files.read.modes);
  if (resolvedMode === "ast" && capabilities) {
    const digest = historicalBytes
      ? sha256(historicalBytes)
      : await sha256File(resolved, signal);
    signal.throwIfAborted();
    const ast = await readAst(
      request,
      resolved,
      size,
      capabilities,
      historicalBytes?.toString("utf8") ??
        (await readFile(resolved, { encoding: "utf8", signal })),
      signal,
      parse,
    );
    return {
      ast,
      ...(includeCapabilities
        ? { capabilities: emitCapabilities ?? capabilities }
        : {}),
      content: JSON.stringify(ast),
      filePath: displayFilePath,
      hasMore: false,
      lines: { requested: [0, 0], returned: [0, 0] },
      requestedMode,
      resolvedMode,
      sha256: digest,
      size,
      truncated: false,
    };
  }
  if (matchPlan) {
    const matchMaxBytes = request.maxBytes ?? FILE_READ_MAX_BYTES;
    validateMaxBytes(matchMaxBytes);
    if (request.lines) validateLineRange(request.lines[0], request.lines[1]);
    const bounds: [number, number] = request.lines ?? [
      0,
      Number.POSITIVE_INFINITY,
    ];
    const matchSlice = historicalBytes
      ? (() => {
          signal.throwIfAborted();
          const collector = new MatchLineCollector(
            matchPlan,
            bounds,
            request.lines,
            matchMaxBytes,
          );
          collector.consume(historicalBytes);
          return {
            ...collector.result(),
            sha256: sha256(historicalBytes),
          };
        })()
      : await readMatchRange(
          resolved,
          matchPlan,
          bounds,
          request.lines,
          matchMaxBytes,
          signal,
        );
    return {
      ...matchSlice,
      ...(includeCapabilities && capabilities
        ? { capabilities: emitCapabilities }
        : {}),
      filePath: displayFilePath,
      requestedMode,
      resolvedMode,
      size,
    };
  }
  const { lines, maxBytes } = validateRequest(request);
  const slice = historicalBytes
    ? (() => {
        const collector = new LineRangeCollector(lines, maxBytes);
        collector.consume(historicalBytes);
        return {
          ...collector.result(size, size),
          sha256: sha256(historicalBytes),
        };
      })()
    : await readLineRange(resolved, size, lines, maxBytes, signal);
  return {
    ...slice,
    ...(includeCapabilities && capabilities
      ? { capabilities: emitCapabilities }
      : {}),
    filePath: displayFilePath,
    requestedMode,
    resolvedMode,
    size,
  };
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
