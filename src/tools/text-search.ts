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
  streamSource,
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

async function visitSourceLines(
  filePath: string,
  workspace: ReturnType<typeof currentWorkspace>,
  signal: AbortSignal,
  visit: (text: string, line: number) => boolean,
) {
  let first = true;
  let remainingProbe = 8192;
  let binary = false;
  let pending = "";
  let line = 0;
  let active = true;
  await streamSource(filePath, workspace, signal, async (part, sinkSignal) => {
    if (first && part.startsWith("\uFEFF")) part = part.slice(1);
    first = false;
    if (remainingProbe > 0) {
      binary ||= part.slice(0, remainingProbe).includes("\0");
      remainingProbe -= part.length;
    }
    if (binary || !active) return !binary && remainingProbe > 0;
    let offset = 0;
    while (offset < part.length) {
      const newline = part.indexOf("\n", offset);
      if (newline < 0) {
        pending += part.slice(offset);
        return true;
      }
      if (line && line % 512 === 0) {
        await Bun.sleep(0);
        throwIfAborted(sinkSignal);
      }
      const raw = pending + part.slice(offset, newline);
      pending = "";
      active = visit(raw.endsWith("\r") ? raw.slice(0, -1) : raw, line++);
      if (!active) return remainingProbe > 0;
      offset = newline + 1;
    }
    return true;
  });
  throwIfAborted(signal);
  // Like split on LF, include a final empty line for a trailing newline.
  if (active && !binary)
    visit(pending.endsWith("\r") ? pending.slice(0, -1) : pending, line);
  return !binary;
}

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

  for (const [windowIndex, filePath] of windowFiles.entries()) {
    throwIfAborted(signal);
    const globalIndex = start.offset + windowIndex;
    const itemPath = display(filePath);
    const pathBytes = Buffer.byteLength(JSON.stringify(itemPath)) - 2;
    const firstLine = globalIndex === start.offset ? start.line : 0;
    const before = items.length;
    const previousBytes = outputBytes;
    const visit = (text: string, line: number) => {
      if (line < firstLine) return true;
      let charge: number | undefined;
      for (const col of matcher.iterateMatches(text)) {
        if (
          globalIndex === start.offset &&
          line === start.line &&
          col < start.col
        )
          continue;
        charge ??=
          Buffer.byteLength(JSON.stringify(text)) -
          2 +
          pathBytes +
          TEXT_SEARCH_ITEM_OVERHEAD_BYTES;
        if (
          items.length - before >= maxPerFile ||
          items.length >= maxTotal ||
          (items.length > 0 &&
            outputBytes + charge > MAX_TEXT_SEARCH_OUTPUT_BYTES)
        ) {
          resume = { col, line, offset: globalIndex };
          return false;
        }
        items.push({ column: col + 1, line: line + 1, path: itemPath, text });
        outputBytes += charge;
      }
      return true;
    };
    try {
      const isText = await visitSourceLines(filePath, workspace, signal, visit);
      if (isText) {
        parsed++;
        if (resume) break;
        continue;
      }
      binary.push(itemPath);
    } catch (error) {
      throwIfAborted(signal);
      if ((error as { code?: string })?.code === "intelligence_budget_exceeded")
        sourceSize.push(itemPath);
      else unreadable.push(itemPath);
    }
    // A late binary probe, size overflow or Git failure invalidates this file only.
    items.length = before;
    outputBytes = previousBytes;
    resume = undefined;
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
