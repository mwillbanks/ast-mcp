import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import { toolFailure, toolSuccess } from "../helpers/mcp-schema";
import {
  RevisionSelectorSchema,
  WorkspaceIdSchema,
} from "../intelligence/contracts/index.ts";
import { currentWorkspace } from "../intelligence/workspace/index.ts";
import { displayPath } from "../runtime/display-path.ts";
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

type Matcher = { find(text: string): Generator<number> };

function compileMatcher(input: TextSearchInput): Matcher {
  const caseSensitive = input.caseSensitive ?? true;
  if (input.regex) {
    let regex: RegExp;
    try {
      regex = new RegExp(input.pattern, `g${caseSensitive ? "" : "i"}`);
    } catch (cause) {
      throw Object.assign(
        new Error(
          `Invalid search pattern: ${cause instanceof Error ? cause.message : String(cause)}`,
        ),
        {
          code: "invalid_pattern",
          retryable: false,
          suggestedNextCall: "text_search with regex=false (literal mode)",
        },
      );
    }
    return {
      *find(text) {
        regex.lastIndex = 0;
        for (let hit = regex.exec(text); hit; hit = regex.exec(text)) {
          yield hit.index;
          if (hit[0].length === 0) regex.lastIndex += 1;
        }
      },
    };
  }
  const needle = caseSensitive ? input.pattern : input.pattern.toLowerCase();
  return {
    *find(text) {
      const haystack = caseSensitive ? text : text.toLowerCase();
      for (
        let index = haystack.indexOf(needle);
        index >= 0;
        index = haystack.indexOf(needle, index + needle.length)
      )
        yield index;
    },
  };
}

// Opaque continuation cursor: eligible-file offset plus the position of the
// first un-emitted match (zero-based line/column) inside that file.
type ScanResume = { col: number; line: number; offset: number };

function invalidCursor(): Error {
  return Object.assign(new Error("Invalid scan continuation cursor"), {
    code: "invalid_scan_cursor",
    retryable: false,
    suggestedNextCall: "Retry without cursor",
  });
}

function encodeCursor(resume: ScanResume): string {
  return Buffer.from(JSON.stringify(resume)).toString("base64url");
}

function decodeCursor(cursor: string): ScanResume {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (
      !value ||
      typeof value !== "object" ||
      !Number.isSafeInteger(value.offset) ||
      value.offset < 0 ||
      !Number.isSafeInteger(value.line ?? 0) ||
      (value.line ?? 0) < 0 ||
      !Number.isSafeInteger(value.col ?? 0) ||
      (value.col ?? 0) < 0
    )
      throw invalidCursor();
    return {
      col: value.col ?? 0,
      line: value.line ?? 0,
      offset: value.offset as number,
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
  const matcher = compileMatcher(input);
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
  const start: ScanResume = input.cursor
    ? decodeCursor(input.cursor)
    : { col: 0, line: 0, offset: 0 };
  if (start.offset > eligible.length)
    throw Object.assign(new Error("Scan continuation cursor is out of range"), {
      code: "invalid_scan_cursor",
      retryable: false,
      suggestedNextCall: "Retry without cursor",
    });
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

  scanFiles: for (const [windowIndex, filePath] of windowFiles.entries()) {
    throwIfAborted(signal);
    const globalIndex = start.offset + windowIndex;
    let source: string;
    try {
      source = await sourceFor(filePath, workspace, signal);
    } catch (error) {
      throwIfAborted(signal);
      if ((error as { code?: string })?.code === "intelligence_budget_exceeded")
        sourceSize.push(display(filePath));
      else unreadable.push(display(filePath));
      continue;
    }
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
          break scanFiles;
        }
        textBytes ??= Buffer.byteLength(text);
        const charge = textBytes + pathBytes + TEXT_SEARCH_ITEM_OVERHEAD_BYTES;
        if (
          items.length > 0 &&
          outputBytes + charge > MAX_TEXT_SEARCH_OUTPUT_BYTES
        ) {
          resume = { col: column0, line: lineIndex, offset: globalIndex };
          break scanFiles;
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
        cursor: encodeCursor(resume),
        remaining: eligible.length - resume.offset,
      };
  } else if (beyond.length > 0 && windowFiles.length > 0) {
    const attemptedEnd = start.offset + windowFiles.length;
    continuation = {
      cursor: encodeCursor({ col: 0, line: 0, offset: attemptedEnd }),
      remaining: eligible.length - attemptedEnd,
    };
  }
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
        "Searches literal text (regex=true for a regular expression) line by line without AST parsing. Returns 1-based path:line:column matches (total counts this call's items) with scan coverage; truncated or windowed results carry a continuation cursor for the remaining matches. Oversized and binary files are reported under scan omitted paths by reason instead of failing the call.",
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
