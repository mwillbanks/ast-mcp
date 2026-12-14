import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import { toolFailure, toolSuccess } from "../helpers/mcp-schema";
import {
  RevisionSelectorSchema,
  WorkspaceIdSchema,
} from "../intelligence/contracts/index.ts";
import { currentWorkspace } from "../intelligence/workspace/index.ts";
import { displayPath } from "../runtime/display-path.ts";
import { sha256 } from "../runtime/hash.ts";
import { compileLineMatcher } from "../runtime/match-pattern.ts";
import {
  catalogLanguage,
  MAX_OMITTED_PATHS,
  resolveScanCandidates,
  type ScanCoverage,
  sourceFor,
  throwIfAborted,
  withScopeMetadata,
} from "./code-intelligence";
import { type ConfiguredExecution, localExecution } from "./configured";
import { IntelligenceOutputSchemas } from "./intelligence-output.ts";

const inputSchema = z
  .object({
    caseSensitive: z.boolean().optional(),
    cursor: z.string().min(1).max(8_192).optional(),
    glob: z.string().min(1).optional(),
    lang: z.string().min(1).optional(),
    languages: z.array(z.string().min(1)).max(64).optional(),
    maxMatchesPerFile: z.number().int().positive().max(100_000).optional(),
    maxMatchesTotal: z.number().int().positive().max(100_000).optional(),
    paths: z.array(z.string().min(1)).min(1).max(50).optional(),
    pattern: z.string().min(1).max(8_192),
    regex: z.boolean().optional(),
    revision: RevisionSelectorSchema.optional(),
    root: z.string().min(1).optional(),
    scan_limit: z.number().int().positive().max(10_000).optional(),
    workspaceId: WorkspaceIdSchema.optional(),
  })
  .strict();

type TextSearchInput = z.infer<typeof inputSchema>;

// Aggregate serialized-items budget, mirroring file_read's 1 MiB default
// match output budget: each item charges its full line-text bytes plus
// path/JSON overhead, so dense matches on one long line cannot expand
// output unboundedly. A single item larger than the budget is still
// emitted alone so the continuation always progresses.
const MAX_TEXT_SEARCH_OUTPUT_BYTES = 1024 * 1024;
const TEXT_SEARCH_ITEM_OVERHEAD_BYTES = 64;

// Opaque continuation cursor (v2): the fingerprint binds it to the minting
// scan's pattern/params/workspace/revision; nextPath is resolved against
// the current eligible list (a bare offset is never trusted), plus the
// first un-emitted match position (zero-based line/column) in that file.
type ScanResume = { col: number; line: number; offset: number };

type ScanCursorV2 = {
  col: number;
  fileOffset: number;
  fp: string;
  line: number;
  nextPath: string;
  v: 2;
};

function invalidCursor(): Error {
  return Object.assign(new Error("Invalid scan continuation cursor"), {
    code: "invalid_scan_cursor",
    retryable: false,
    suggestedNextCall: "Retry without cursor",
  });
}

// Local mirror of code-intelligence's scanFingerprint: that helper is not
// exported and its cursor payload carries no line/column, so it cannot be
// reused here without changing that module.
function scanFingerprint(
  input: TextSearchInput,
  root: string,
  workspace: ReturnType<typeof currentWorkspace>,
): string {
  return sha256(
    JSON.stringify([
      input.pattern,
      input.regex ?? false,
      input.caseSensitive ?? true,
      input.paths ?? null,
      input.glob ?? null,
      root,
      input.lang ?? null,
      input.languages ?? null,
      workspace?.workspaceId ?? workspace?.checkoutRoot ?? root,
      input.revision ??
        workspace?.selectedRevision.revisionId ??
        workspace?.selectedRevision.selector ??
        null,
    ]),
  ).slice(0, 16);
}

function encodeCursor(
  fp: string,
  nextPath: string,
  resume: ScanResume,
): string {
  const cursor: ScanCursorV2 = {
    col: resume.col,
    fileOffset: resume.offset,
    fp,
    line: resume.line,
    nextPath,
    v: 2,
  };
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(
  cursor: string,
  fingerprint: string,
): { col: number; line: number; nextPath: string } {
  try {
    const value = JSON.parse(
      Buffer.from(cursor, "base64url").toString(),
    ) as Partial<ScanCursorV2>;
    if (
      !value ||
      typeof value !== "object" ||
      value.v !== 2 ||
      value.fp !== fingerprint ||
      typeof value.nextPath !== "string" ||
      !value.nextPath ||
      !Number.isSafeInteger(value.line) ||
      (value.line as number) < 0 ||
      !Number.isSafeInteger(value.col) ||
      (value.col as number) < 0 ||
      !Number.isSafeInteger(value.fileOffset) ||
      (value.fileOffset as number) < 0
    )
      throw invalidCursor();
    return {
      col: value.col as number,
      line: value.line as number,
      nextPath: value.nextPath,
    };
  } catch (error) {
    throw (error as { code?: string })?.code === "invalid_scan_cursor"
      ? error
      : invalidCursor();
  }
}

type TextSearchItem = {
  column: number;
  line: number;
  path: string;
  text: string;
};

async function executeTextSearch(
  input: TextSearchInput,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  throwIfAborted(signal);
  const matcher = compileLineMatcher({
    caseSensitive: input.caseSensitive,
    messagePrefix: "Invalid search pattern",
    pattern: input.pattern,
    regex: input.regex,
    suggestedNextCall: "text_search with regex=false (literal mode)",
  });
  const maxPerFile = input.maxMatchesPerFile ?? 100;
  const maxTotal = input.maxMatchesTotal ?? 1_000;
  const { files: candidates, root } = await resolveScanCandidates(
    { glob: input.glob, paths: input.paths, root: input.root },
    signal,
  );
  const workspace = currentWorkspace();
  const display = (file: string) =>
    displayPath(root, file, workspace?.checkoutRoot);
  const wanted = input.languages
    ? new Set(input.languages)
    : input.lang
      ? new Set([input.lang])
      : undefined;
  const eligible: string[] = [];
  const unsupported: string[] = [];
  for (const [index, file] of candidates.entries()) {
    if (index % 64 === 0) await Bun.sleep(0);
    throwIfAborted(signal);
    if (!wanted) eligible.push(file);
    else {
      const language = catalogLanguage(file);
      if (language && wanted.has(language)) eligible.push(file);
      else unsupported.push(display(file));
    }
  }
  const fingerprint = scanFingerprint(input, root, workspace);
  let start: ScanResume = { col: 0, line: 0, offset: 0 };
  if (input.cursor) {
    const decoded = decodeCursor(input.cursor, fingerprint);
    const offset = eligible.findIndex(
      (file) => display(file) === decoded.nextPath,
    );
    if (offset < 0) throw invalidCursor();
    start = { col: decoded.col, line: decoded.line, offset };
  }
  const scanLimit = input.scan_limit ?? 500;
  const windowFiles = eligible.slice(start.offset, start.offset + scanLimit);
  const beyond = eligible.slice(start.offset + scanLimit);
  const scanLimitPaths = beyond.map(display);
  const unreadable: string[] = [];
  const sourceSize: string[] = [];
  const binary: string[] = [];
  const items: TextSearchItem[] = [];
  let outputBytes = 0;
  let parsed = 0;
  let resume: ScanResume | undefined;

  const SCAN_CONCURRENCY = 4;
  let stopped = false;
  for (
    let chunkStart = 0;
    chunkStart < windowFiles.length && !stopped;
    chunkStart += SCAN_CONCURRENCY
  ) {
    throwIfAborted(signal);
    const chunk = windowFiles.slice(chunkStart, chunkStart + SCAN_CONCURRENCY);
    const reads = await Promise.all(
      chunk.map(async (chunkPath) => {
        try {
          return {
            ok: true as const,
            source: await sourceFor(chunkPath, workspace, signal),
          };
        } catch (error) {
          return { ok: false as const, error };
        }
      }),
    );
    throwIfAborted(signal);
    for (const [chunkIndex, read] of reads.entries()) {
      const windowIndex = chunkStart + chunkIndex;
      const filePath = chunk[chunkIndex]!;
      throwIfAborted(signal);
      const globalIndex = start.offset + windowIndex;
      if (!read.ok) {
        if (
          (read.error as { code?: string })?.code ===
          "intelligence_budget_exceeded"
        )
          sourceSize.push(display(filePath));
        else unreadable.push(display(filePath));
        continue;
      }
      let source = read.source;
      if (source.startsWith("\uFEFF")) source = source.slice(1);
      // First-chunk NUL check, mirroring runtime file capabilities.
      if (source.slice(0, 8192).includes("\0")) {
        binary.push(display(filePath));
        continue;
      }
      parsed += 1;
      const resumeFile =
        globalIndex === start.offset && (start.line > 0 || start.col > 0);
      const itemPath = display(filePath);
      const pathBytes = Buffer.byteLength(itemPath);
      const lines = source.split("\n");
      let fileMatches = 0;
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        if (resumeFile && lineIndex < start.line) continue;
        if (lineIndex % 512 === 0) await Bun.sleep(0);
        throwIfAborted(signal);
        const text = lines[lineIndex]!.endsWith("\r")
          ? lines[lineIndex]!.slice(0, -1)
          : lines[lineIndex]!;
        let textBytes: number | undefined;
        for (const column0 of matcher.find(text)) {
          if (resumeFile && lineIndex === start.line && column0 < start.col)
            continue;
          if (fileMatches >= maxPerFile || items.length >= maxTotal) {
            resume = { col: column0, line: lineIndex, offset: globalIndex };
            stopped = true;
            break;
          }
          textBytes ??= Buffer.byteLength(text);
          const charge =
            textBytes + pathBytes + TEXT_SEARCH_ITEM_OVERHEAD_BYTES;
          if (
            items.length > 0 &&
            outputBytes + charge > MAX_TEXT_SEARCH_OUTPUT_BYTES
          ) {
            resume = { col: column0, line: lineIndex, offset: globalIndex };
            stopped = true;
            break;
          }
          items.push({
            column: column0 + 1,
            line: lineIndex + 1,
            path: itemPath,
            text,
          });
          outputBytes += charge;
          fileMatches += 1;
        }
        if (stopped) break;
      }
      if (stopped) break;
    }
  }

  const floodUnscanned = resume
    ? eligible
        .slice(resume.offset + 1, start.offset + windowFiles.length)
        .map(display)
    : [];
  const omittedPaths = {
    parsedFacts: [] as string[],
    scanLimit: [...scanLimitPaths, ...floodUnscanned],
    sourceBytes: [] as string[],
    sourceSize,
    unreadable,
    unsupported: [...unsupported, ...binary],
  };
  const omissions = Object.fromEntries(
    Object.entries(omittedPaths).map(([reason, paths]) => [
      reason,
      paths.length,
    ]),
  ) as ScanCoverage["omissions"];
  const incomplete = Object.values(omittedPaths).some(
    (paths) => paths.length > 0,
  );
  // Emit a continuation only when this call advanced past its start position;
  // a cursor at the start would deterministically re-fail the same way.
  let continuation: ScanCoverage["continuation"];
  if (resume) {
    const progressed =
      resume.offset > start.offset ||
      (resume.offset === start.offset && resume.line > start.line) ||
      (resume.offset === start.offset &&
        resume.line === start.line &&
        resume.col > start.col) ||
      items.length > 0;
    if (progressed)
      continuation = {
        cursor: encodeCursor(
          fingerprint,
          display(eligible[resume.offset]!),
          resume,
        ),
      };
  } else if (beyond.length > 0 && windowFiles.length > 0) {
    const attemptedEnd = start.offset + windowFiles.length;
    continuation = {
      cursor: encodeCursor(fingerprint, display(eligible[attemptedEnd]!), {
        col: 0,
        line: 0,
        offset: attemptedEnd,
      }),
    };
  }
  // `exhaustive` is page-local: it describes this window only. Following
  // the continuation chain to the final page covers the whole scan
  // (byte-budget and match-cap stops resume at the next un-emitted match,
  // each cursor fingerprinted to this scan), so a fully-paged chain is
  // exhaustive exactly when its final page is.
  const scan: ScanCoverage = {
    candidates: candidates.length,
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
    parsed,
    truncated: incomplete,
  };
  return withScopeMetadata(
    { items, total: items.length, truncated: resume !== undefined },
    scan,
    0,
  );
}

export default function registerTextSearchTools(
  server: McpServer,
  execute: ConfiguredExecution = localExecution,
) {
  server.registerTool(
    "text_search",
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description:
        "Literal text search (regex=true for regex); 1-based path:line:column matches. Paged via top-level cursor; oversized/binary omitted under scan by reason.",
      inputSchema,
      outputSchema: IntelligenceOutputSchemas.textSearch,
      title: "Text Search",
    },
    async (input: TextSearchInput, context) => {
      try {
        const upstream =
          context.mcpReq?.signal ??
          (context as { signal?: AbortSignal }).signal;
        return toolSuccess(
          await execute(
            input,
            (executeSignal) =>
              executeTextSearch(
                input,
                executeSignal ?? upstream ?? new AbortController().signal,
              ),
            context,
            "text_search",
          ),
        );
      } catch (error) {
        return toolFailure(error);
      }
    },
  );
}
