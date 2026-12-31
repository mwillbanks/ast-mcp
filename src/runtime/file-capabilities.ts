import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";

import { currentConfig, type ResolvedConfig } from "../config";
import {
  supportsUnifiedDiff,
  type PatchStrategyName,
} from "../config/patch-strategies";
import {
  countSyntaxErrors,
  defaultLanguageRegistry,
  ParserError,
  type ParserLanguageId,
  type ParserWorkerPool,
  parseSource,
} from "../intelligence/parser/index.ts";
import { detectAstLanguage } from "../patch/languages";
import { parseStructuredDocument } from "./document-inspection";
import { FILE_HASH_CHUNK_BYTES } from "./hash";
import { resolveWritablePath } from "./paths";

export type FileReadMode = "auto" | "ast" | "text";
export type { PatchStrategyName } from "../config/patch-strategies";
export type AiderMatcher =
  | "exact"
  | "whitespace"
  | "relative-indentation"
  | "diff-match-patch";
export type FileKind = "source" | "document" | "text" | "binary";
export type ParseStatus = "parseable" | "invalid" | "unsupported";

export interface FileCapabilities {
  effective: {
    aiderMatchers: AiderMatcher[];
    patch: PatchStrategyName[];
    read: Array<Exclude<FileReadMode, "auto">>;
  };
  filePath: string;
  generation: number;
  intrinsic: {
    patch: PatchStrategyName[];
    read: Array<Exclude<FileReadMode, "auto">>;
    search: Array<"ast">;
  };
  kind: FileKind;
  language?: string;
  parseErrorCount?: number;
  parseStatus: ParseStatus;
  size: number;
}

const documentExtensions = new Set([
  ".json",
  ".jsonc",
  ".toml",
  ".yaml",
  ".yml",
]);
const astPatchDocumentExtensions = new Set([".json", ".yaml", ".yml"]);

export function sourceParserPackOmitted(
  filePath: string,
  language = detectAstLanguage(filePath),
): boolean {
  return (
    language !== undefined &&
    !documentExtensions.has(path.extname(filePath).toLowerCase()) &&
    defaultLanguageRegistry.parserPackOmitted(language)
  );
}

function configuredMethods(config: ResolvedConfig) {
  return {
    aiderMatchers: config.files.patch.aiderMatchers,
    patch: config.files.patch.strategies,
    read: config.files.read.modes,
  };
}

function intersection<T extends string>(left: T[], right: T[]): T[] {
  const permitted = new Set(right);
  return left.filter((value) => permitted.has(value));
}

/** Retain only a parser-sized snapshot or the binary probe. Full readers
 * additionally consume every byte for their own range and digest. */
export async function readWorkingSnapshot(
  filePath: string,
  retain: number,
  signal?: AbortSignal,
  consume?: (chunk: Buffer) => void,
) {
  signal?.throwIfAborted();
  const before = await lstat(filePath, { bigint: true });
  signal?.throwIfAborted();
  if (!before.isFile()) throw new Error(`Not a regular file: ${filePath}`);
  const size = Number(before.size);
  const bytes = Buffer.allocUnsafe(
    size <= retain ? size : Math.min(retain, 8192),
  );
  const expected = consume ? size : bytes.length;
  let offset = 0;
  if (expected > 0) {
    const stream = createReadStream(filePath, {
      end: expected - 1,
      highWaterMark: FILE_HASH_CHUNK_BYTES,
      signal,
    });
    try {
      for await (const chunk of stream) {
        signal?.throwIfAborted();
        if (offset < bytes.length) chunk.copy(bytes, offset);
        consume?.(chunk);
        offset += chunk.length;
      }
    } finally {
      stream.destroy();
    }
  }
  const after = await lstat(filePath, { bigint: true });
  signal?.throwIfAborted();
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs ||
    before.size !== after.size ||
    offset !== expected
  )
    throw Object.assign(
      new Error("File changed during read; retry the request"),
      {
        code: "file_changed",
        retryable: true,
        suggestedNextCall: consume ? "file_read" : "file_capabilities",
      },
    );
  return { bytes, size, binary: bytes.subarray(0, 8192).includes(0) };
}

export function capabilitySourceLimit(
  filePath: string,
  language?: string,
  historical = false,
) {
  if (documentExtensions.has(path.extname(filePath).toLowerCase()))
    return 1024 * 1024;
  return !historical && (language ?? detectAstLanguage(filePath))
    ? 2 * 1024 * 1024
    : 8192;
}

async function parseState(
  filePath: string,
  language: string | undefined,
  source: string,
  signal?: AbortSignal,
  parse?: ParserWorkerPool["parse"],
  diagnosticsOnly = false,
) {
  signal?.throwIfAborted();
  const extension = path.extname(filePath).toLowerCase();
  if (documentExtensions.has(extension)) {
    try {
      parseStructuredDocument(filePath, source);
      return { errorCount: 0, status: "parseable" as const };
    } catch {
      signal?.throwIfAborted();
      return { errorCount: 1, status: "invalid" as const };
    }
  }
  if (!language)
    return { errorCount: undefined, status: "unsupported" as const };
  try {
    const request = {
      languageId: language as ParserLanguageId,
      source,
    };
    if (diagnosticsOnly) {
      const errorCount = countSyntaxErrors(request);
      return {
        errorCount,
        status:
          errorCount === 0 ? ("parseable" as const) : ("invalid" as const),
      };
    }
    const facts = parse
      ? await parse(request, { signal })
      : parseSource(request);
    const errorCount = facts.diagnostics.filter(
      (diagnostic) => diagnostic.severity === "error",
    ).length;
    return {
      errorCount,
      facts,
      status: errorCount === 0 ? ("parseable" as const) : ("invalid" as const),
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (
      parse &&
      error instanceof ParserError &&
      error.code !== "invalid-language" &&
      error.code !== "source-too-large"
    )
      throw error;
    return { errorCount: undefined, status: "unsupported" as const };
  }
}

function supportsAstRead(
  isBinary: boolean,
  isDocument: boolean,
  language: string | undefined,
  parseStatus: ParseStatus,
): boolean {
  if (isBinary || parseStatus !== "parseable") return false;
  return isDocument || Boolean(language);
}

function supportsAstPatch(
  astRead: boolean,
  isDocument: boolean,
  extension: string,
  language: string | undefined,
): boolean {
  if (!astRead || language === "markdown") return false;
  return !isDocument || astPatchDocumentExtensions.has(extension);
}

function intrinsicMethods(
  isBinary: boolean,
  isDocument: boolean,
  extension: string,
  language: string | undefined,
  parseStatus: ParseStatus,
) {
  const read: Array<"ast" | "text"> = [];
  const patch: PatchStrategyName[] = [];
  const astRead = supportsAstRead(isBinary, isDocument, language, parseStatus);
  const astPatch = supportsAstPatch(astRead, isDocument, extension, language);
  if (astRead) read.push("ast");
  if (!isBinary) read.push("text");
  if (astPatch) patch.push("ast");
  if (!isBinary) patch.push("aider_block");
  if (!isBinary && supportsUnifiedDiff()) patch.push("unified_diff");
  return { astRead, patch, read };
}

function classifyFile(
  isBinary: boolean,
  isDocument: boolean,
  language: string | undefined,
): FileKind {
  if (isBinary) return "binary";
  if (isDocument) return "document";
  if (language) return "source";
  return "text";
}

export async function inspectFileCapabilities(
  filePath: string,
  languageOverride?: string,
  signal?: AbortSignal,
  parse?: ParserWorkerPool["parse"],
): Promise<FileCapabilities> {
  signal?.throwIfAborted();
  const snapshot = await readWorkingSnapshot(
    filePath,
    capabilitySourceLimit(filePath, languageOverride),
    signal,
  );
  const inspection = await inspectCapabilitySnapshot(
    filePath,
    languageOverride,
    snapshot,
    signal,
    parse,
  );
  return inspection.capabilities;
}

export async function inspectCapabilitySnapshot(
  filePath: string,
  languageOverride: string | undefined,
  snapshot: { binary: boolean; size: number; bytes: Buffer },
  signal?: AbortSignal,
  parse?: ParserWorkerPool["parse"],
) {
  const complete =
    snapshot.bytes.length === snapshot.size &&
    snapshot.size <= capabilitySourceLimit(filePath, languageOverride);
  return inspectContent(
    filePath,
    languageOverride,
    {
      binary: snapshot.binary,
      size: snapshot.size,
      source:
        complete && !snapshot.binary
          ? snapshot.bytes.toString("utf8")
          : undefined,
    },
    signal,
    parse,
  );
}

// Patch and write preflight already own a hash-verified, lossless UTF-8
// snapshot under the mutation input limit. Do not reopen the live path or
// use the smaller inspection limits to weaken structural overwrite guards.
export async function inspectPatchCapabilities(
  filePath: string,
  source: string,
) {
  const nul = source.slice(0, 8192).indexOf("\0");
  const inspection = await inspectContent(filePath, undefined, {
    binary: nul >= 0 && Buffer.byteLength(source.slice(0, nul)) < 8192,
    size: Buffer.byteLength(source),
    source,
    diagnosticsOnly: true,
  });
  return inspection.capabilities;
}

async function inspectContent(
  filePath: string,
  languageOverride: string | undefined,
  snapshot: {
    binary: boolean;
    size: number;
    source?: string;
    diagnosticsOnly?: boolean;
  },
  signal?: AbortSignal,
  parse?: ParserWorkerPool["parse"],
) {
  const config = await currentConfig();
  const configured = configuredMethods(config);
  const language = languageOverride ?? detectAstLanguage(filePath);
  const extension = path.extname(filePath).toLowerCase();
  const isBinary = snapshot.binary;
  const state =
    isBinary || snapshot.source === undefined
      ? { status: "unsupported" as const, errorCount: undefined }
      : await parseState(
          filePath,
          language,
          snapshot.source,
          signal,
          parse,
          snapshot.diagnosticsOnly,
        );
  signal?.throwIfAborted();
  const isDocument = documentExtensions.has(extension);
  const intrinsic = intrinsicMethods(
    isBinary,
    isDocument,
    extension,
    language,
    state.status,
  );
  const patch = sourceParserPackOmitted(filePath, language)
    ? []
    : intrinsic.patch;
  const capabilities: FileCapabilities = {
    effective: {
      aiderMatchers: configured.aiderMatchers,
      patch: intersection(patch, configured.patch),
      read: intersection(intrinsic.read, configured.read),
    },
    filePath,
    generation: config.generation,
    intrinsic: {
      patch,
      read: intrinsic.read,
      search: intrinsic.astRead ? ["ast"] : [],
    },
    kind: classifyFile(isBinary, isDocument, language),
    language,
    parseErrorCount: state.errorCount,
    parseStatus: state.status,
    size: snapshot.size,
  };
  return { capabilities, facts: "facts" in state ? state.facts : undefined };
}

export async function inspectFileCapabilitiesSafely(filePaths: string[]) {
  return Promise.all(
    filePaths.map(async (filePath) =>
      inspectFileCapabilities(await resolveWritablePath(filePath, "read")),
    ),
  );
}

export async function validateStructuredCandidate(
  capabilities: FileCapabilities,
  candidate: string,
): Promise<void> {
  if (capabilities.kind === "document") {
    try {
      parseStructuredDocument(capabilities.filePath, candidate);
      return;
    } catch (error) {
      throw Object.assign(
        new Error(
          `Patch candidate is not valid ${capabilities.language ?? "structured data"}: ${error instanceof Error ? error.message : String(error)}`,
        ),
        { code: "candidate_parse_error", retryable: true },
      );
    }
  }
  if (!capabilities.language || capabilities.kind !== "source") return;
  // Generic SQL recovery nodes do not establish dialect syntax validity.
  if (capabilities.language === "sql") return;
  if (capabilities.parseErrorCount === undefined) return;
  let candidateErrors: number;
  try {
    candidateErrors = countSyntaxErrors({
      languageId: capabilities.language as ParserLanguageId,
      source: candidate,
    });
  } catch {
    candidateErrors = Number.POSITIVE_INFINITY;
  }
  if (
    capabilities.parseErrorCount !== undefined &&
    candidateErrors > capabilities.parseErrorCount
  )
    throw Object.assign(
      new Error("Patch candidate increases structural parse errors"),
      {
        code: "candidate_parse_error",
        details: {
          before: capabilities.parseErrorCount,
          candidate: candidateErrors,
        },
        retryable: true,
      },
    );
}
