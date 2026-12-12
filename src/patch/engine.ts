import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  open,
  type FileHandle,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import type { McpServer } from "@modelcontextprotocol/server";
import { DiffMatchPatch, DiffOp } from "diff-match-patch-ts";

import { currentConfig } from "../config";
import {
  beginMutation,
  completeMutation,
  failMutation,
  mutationOperationId,
  recordMutationCommit,
  recordMutationRollback,
  tryUnindexedPatchPublication,
} from "../intelligence/mutation/index.ts";
import { currentWorkspace } from "../intelligence/workspace/context.ts";
import { receiptServerId, receiptSessionId } from "../runtime/approval";
import {
  applyFileChattr,
  type FileChattr,
  publishesSharedFileAttributes,
  resultingFileChattr,
  validateFileChattr,
} from "../runtime/attributes";
import { resultPathFor } from "../runtime/display-path";
import {
  type FileCapabilities,
  inspectFileCapabilities,
  sourceParserPackOmitted,
  validateStructuredCandidate,
} from "../runtime/file-capabilities";
import { FILE_READ_MAX_BATCH } from "../runtime/file-read";
import { readFileSnapshot } from "../runtime/file-snapshot";
import { formatContent } from "../runtime/format";
import { sha256 } from "../runtime/hash";
import {
  type FileLockLease,
  type FileLockOptions,
  withFencedFileLock,
  withFencedFileLocks,
} from "../runtime/locks";
import { canCreatePrivateMutationPath } from "../runtime/mutation-coordination";
import {
  ensureParentDirectories,
  removeCreatedDirectories,
  revalidateWritePath,
} from "../runtime/parent-directories";
import { resolveWritablePath } from "../runtime/paths";
import { requireExpectedHash, verifyExpectedHash } from "../runtime/policy";
import {
  FileSnapshotCollection,
  stageFileSnapshot,
} from "../runtime/snapshot-blob";
import {
  evaluateSqlCandidate,
  resolveSqlAssistanceOptions,
  type ResolvedSqlAssistanceOptions,
  type SqlAssistanceOptions,
  type SqlPatchDecision,
} from "../runtime/sql-assistance";
import {
  type AiderBlock,
  type AstRule,
  type PatchStrategyContext,
  type PatchStrategyMetadata,
  patchStrategyAdapter,
} from "./strategy";

const patchSignals = new AsyncLocalStorage<AbortSignal | undefined>();

// Internal results carry the absolute createdDirectories rollback ledger;
// clone+convert a copy for emission so rollback keeps the original array.
function displayResult(
  result: Record<string, unknown>,
): Record<string, unknown> {
  const createdDirectories = result.createdDirectories;
  return Array.isArray(createdDirectories)
    ? {
        ...result,
        createdDirectories: createdDirectories.map((directory) =>
          resultPathFor(directory as string),
        ),
      }
    : result;
}

async function readText(filePath: string): Promise<string> {
  const { content: bytes } = await readFileSnapshot(
    filePath,
    patchSignals.getStore(),
  );
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes))
    throw Object.assign(new Error("File patches require lossless UTF-8 text"), {
      code: "invalid_text_encoding",
      retryable: false,
    });
  return text;
}

export interface PatchRequest {
  aiderBlock?: AiderBlock;
  astRule?: AstRule;
  diff?: boolean;
  expectedSha256?: string;
  filePath: string;
  patchStrategy: "ast" | "aider_block";
  preview?: boolean;
  sql?: SqlAssistanceOptions;
}

export interface PatchBatchRequest {
  aiderBlocks?: AiderBlock[];
  astRules?: AstRule[];
  chattr?: FileChattr;
  diff?: boolean;
  expectedSha256?: string;
  patchStrategy?: "ast" | "aider_block";
  preview?: boolean;
  previewReceipt?: string;
  sql?: SqlAssistanceOptions;
}

export type PatchBatch = Record<string, PatchBatchRequest>;

export interface FileWriteRequest {
  chattr?: FileChattr;
  content: string;
  expectedSha256?: string;
}

export type FileWriteBatch = Record<string, FileWriteRequest>;

function temporary(filePath: string): string {
  const extension = path.extname(filePath);
  return path.join(
    path.dirname(filePath),
    `${path.basename(filePath, extension)}.ast-mcp-${randomUUID()}${extension}`,
  );
}

async function removeTemporary(filePath: string) {
  try {
    await unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function ignoreFailure(operation: Promise<unknown>): Promise<void> {
  try {
    await operation;
  } catch {}
}

async function commit(
  filePath: string,
  content: string,
  mode?: number,
  expectedSha256?: string,
  chattr?: FileChattr,
  alreadyFormatted = false,
  beforeReplace?: () => Promise<void>,
): Promise<{
  chattr: Awaited<ReturnType<typeof resultingFileChattr>>;
  createdDirectories: string[];
  sha256: string;
}> {
  const next = temporary(filePath);
  const createdDirectories: string[] = [];
  let committed = false;
  let output: FileHandle | undefined;
  let temporaryCreated = false;
  const primaryFailures: unknown[] = [];
  try {
    await ensureParentDirectories(filePath, createdDirectories, beforeReplace);
    const formatted = alreadyFormatted
      ? content
      : await formatContent(filePath, content);
    await beforeReplace?.();
    await revalidateWritePath(filePath);
    output = await open(next, "wx", mode);
    temporaryCreated = true;
    const handle = output;
    await handle.writeFile(formatted, { encoding: "utf8" });
    if (mode !== undefined) {
      await beforeReplace?.();
      await chmod(next, mode);
    }
    await applyFileChattr(next, chattr, beforeReplace);
    await handle.sync();
    await output.close();
    output = undefined;
    const committedChattr = await resultingFileChattr(next);
    const committedSha256 = sha256(formatted);
    if (expectedSha256) {
      const current = await readText(filePath);
      const actual = sha256(current);
      verifyExpectedHash(expectedSha256, actual);
    }
    await beforeReplace?.();
    await revalidateWritePath(filePath);
    await rename(next, filePath);
    temporaryCreated = false;
    committed = true;
    return {
      chattr: committedChattr,
      createdDirectories,
      sha256: committedSha256,
    };
  } catch (error) {
    primaryFailures.push(error);
    throw error;
  } finally {
    const failures = [...primaryFailures];
    const affectedPaths = new Set<string>();
    try {
      await output?.close();
    } catch (error) {
      failures.push(error);
      affectedPaths.add(next);
    }
    try {
      if (temporaryCreated) await removeTemporary(next);
    } catch (error) {
      failures.push(error);
      affectedPaths.add(next);
    }
    if (!committed) {
      try {
        await removeCreatedDirectories(createdDirectories);
      } catch (error) {
        failures.push(error);
        for (const directory of createdDirectories)
          affectedPaths.add(directory);
      }
    }
    if (failures.length > primaryFailures.length)
      throw Object.assign(
        new AggregateError(
          failures,
          "File write failed and cleanup was incomplete",
        ),
        { details: { affectedPaths: [...affectedPaths] } },
      );
  }
}
// Each line keeps its terminator, so an empty file has no lines and a missing final newline is a change.
const lineTokens = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

function changedRange(before: string, after: string) {
  const beforeLines = lineTokens(before);
  const afterLines = lineTokens(after);
  let start = 0;
  while (
    start < beforeLines.length &&
    start < afterLines.length &&
    beforeLines[start] === afterLines[start]
  )
    start += 1;
  let beforeEnd = beforeLines.length;
  let afterEnd = afterLines.length;
  while (
    beforeEnd > start &&
    afterEnd > start &&
    beforeLines[beforeEnd - 1] === afterLines[afterEnd - 1]
  ) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }
  return { afterEnd, afterLines, beforeEnd, beforeLines, start };
}

interface LineHunk {
  added: string[];
  afterStart: number;
  beforeStart: number;
  removed: string[];
}

// Each line shared by both sides becomes one UTF-16 code unit; codes 0 and 1 mark lines found on only one side.
const MAX_ENCODED_LINES = 0x10000;
// diff_main blocks the event loop, so a slow span stops early and is reported as approximate.
const DIFF_BUDGET_MS = 200;

export function lineHunks(
  before: string,
  after: string,
  budgetMs = DIFF_BUDGET_MS,
): { approximate: boolean; hunks: LineHunk[] } {
  if (before === after) return { approximate: false, hunks: [] };
  const { afterEnd, afterLines, beforeEnd, beforeLines, start } = changedRange(
    before,
    after,
  );
  const removedSpan = beforeLines.slice(start, beforeEnd);
  const addedSpan = afterLines.slice(start, afterEnd);
  const beforeSet = new Set(removedSpan);
  const afterSet = new Set(addedSpan);
  const codes = new Map<string, string>();
  const encode = (lines: string[], other: Set<string>, solo: string) => {
    let encoded = "";
    for (const line of lines) {
      if (!other.has(line)) {
        encoded += solo;
        continue;
      }
      let code = codes.get(line);
      if (code === undefined) {
        code = String.fromCharCode(codes.size + 2);
        codes.set(line, code);
      }
      encoded += code;
    }
    return encoded;
  };
  const encodedBefore = encode(removedSpan, afterSet, "\u0000");
  const encodedAfter = encode(addedSpan, beforeSet, "\u0001");
  const encodingLimit = codes.size + 2 > MAX_ENCODED_LINES;
  if (encodingLimit || codes.size === 0)
    return {
      approximate: encodingLimit,
      hunks: [
        {
          added: addedSpan,
          afterStart: start,
          beforeStart: start,
          removed: removedSpan,
        },
      ],
    };
  const hunks: LineHunk[] = [];
  let beforeLine = start;
  let afterLine = start;
  let hunk: LineHunk | undefined;
  const deadline = Date.now() + budgetMs;
  // A positive Diff_Timeout enables the half-match shortcut, which can return a non-minimal diff.
  const operations = Object.assign(new DiffMatchPatch(), {
    Diff_Timeout: 0,
  }).diff_main(encodedBefore, encodedAfter, false, deadline);
  const approximate = Date.now() > deadline;
  for (const [operation, text] of operations) {
    if (operation === DiffOp.Equal) {
      hunk = undefined;
      beforeLine += text.length;
      afterLine += text.length;
      continue;
    }
    if (!hunk) {
      hunk = {
        added: [],
        afterStart: afterLine,
        beforeStart: beforeLine,
        removed: [],
      };
      hunks.push(hunk);
    }
    // Codes can form surrogate pairs, so count UTF-16 units rather than iterating code points.
    for (let index = 0; index < text.length; index += 1)
      if (operation === DiffOp.Delete)
        hunk.removed.push(beforeLines[beforeLine++]!);
      else hunk.added.push(afterLines[afterLine++]!);
  }
  return { approximate, hunks };
}

const DIFF_LINE_LIMIT = 200;

function unifiedDiff(filePath: string, hunks: LineHunk[]): string {
  if (hunks.length === 0) return "";
  // An empty side names the line it follows, as unified diff headers do.
  const range = (start: number, count: number) =>
    `${count === 0 ? start : start + 1},${count}`;
  const lines = [`--- ${filePath}`, `+++ ${filePath}`];
  const emit = (prefix: string, line: string) => {
    if (lines.length > DIFF_LINE_LIMIT) return;
    const text = line.replace(/\r?\n$/, "");
    if (text === line)
      lines.push(`${prefix}${text}`, "\\ No newline at end of file");
    else lines.push(`${prefix}${text}`);
  };
  for (const hunk of hunks) {
    if (lines.length > DIFF_LINE_LIMIT) break;
    lines.push(
      `@@ -${range(hunk.beforeStart, hunk.removed.length)} +${range(hunk.afterStart, hunk.added.length)} @@`,
    );
    for (const line of hunk.removed) emit("-", line);
    for (const line of hunk.added) emit("+", line);
  }
  return lines.length > DIFF_LINE_LIMIT
    ? [...lines.slice(0, DIFF_LINE_LIMIT - 1), "... diff truncated"].join("\n")
    : lines.join("\n");
}

function patchChanges(
  filePath: string,
  before: string,
  after: string,
  diff: boolean | undefined,
) {
  const { approximate, hunks } = lineHunks(before, after);
  let added = 0;
  let removed = 0;
  for (const hunk of hunks) {
    added += hunk.added.length;
    removed += hunk.removed.length;
  }
  return {
    changedLines: {
      added,
      removed,
      startLine: hunks[0] ? hunks[0].beforeStart + 1 : null,
      ...(approximate ? { approximate } : {}),
    },
    ...(diff ? { diff: unifiedDiff(filePath, hunks) } : {}),
  };
}

interface PatchSqlBinding {
  options?: Readonly<SqlAssistanceOptions>;
  defaults: Readonly<SqlAssistanceOptions>;
  resolved: Readonly<ResolvedSqlAssistanceOptions>;
}

interface PatchContext extends PatchStrategyContext {
  actual: string;
  capabilities: FileCapabilities;
  request: PatchBatchRequest;
  sqlBinding?: PatchSqlBinding;
}

type PreviewMetadata = PatchStrategyMetadata;

interface PreviewReceipt {
  candidate: string;
  candidateSha256: string;
  chattr?: FileChattr;
  configurationIdentity: string;
  expiresAt: number;
  expiryTimer: ReturnType<typeof setTimeout>;
  filePath: string;
  generation: number;
  metadata: PreviewMetadata;
  normalizedOperations: Pick<
    PatchBatchRequest,
    "aiderBlocks" | "astRules" | "chattr" | "patchStrategy" | "sql"
  >;
  sqlBinding?: PatchSqlBinding;
  sqlDecision?: SqlPatchDecision;
  payloadBytes: number;
  sessionId: string;
  sourceSha256: string;
  workspaceBinding: {
    dirtyOverlayId: string | null;
    repositoryId: string;
    revisionId: string;
    storageDomainId: string;
    workspaceId: string;
  } | null;
}

const PREVIEW_RECEIPT_TTL_MS = 5 * 60 * 1000;
const previewConfigurationIdentity = (
  config: Awaited<ReturnType<typeof currentConfig>>,
) =>
  sha256(
    JSON.stringify({
      dependencies: config.dependencies,
      formatting: config.formatting,
      patch: config.files.patch,
      projectRoot: config.projectRoot,
      safety: config.safety,
      sources: config.sources,
      trustedRoots: config.trustedRoots,
      version: config.version,
      workspace: config.workspace,
    }),
  );
const MAX_PREVIEW_CANDIDATE_BYTES = 4 * 1024 * 1024;
const MAX_PREVIEW_SESSION_BYTES = 16 * 1024 * 1024;
const MAX_PREVIEW_SESSION_RECEIPTS = 32;
const previewReceipts = new Map<string, PreviewReceipt>();
const expiredPreviewReceipts = new Set<string>();
const reservedPreviewReceipts = new Map<string, symbol>();
const previewReservation = new AsyncLocalStorage<symbol>();

/** Closed MCP connections cannot reuse or retain uncommitted preview payloads. */
export function clearPreviewReceipts(connection: McpServer): void {
  const prefix = JSON.stringify(receiptServerId(connection));
  for (const [token, receipt] of previewReceipts) {
    if (!receipt.sessionId.startsWith("[" + prefix + ",")) continue;
    // In-flight mutations still own their receipts until their outcome settles.
    if (reservedPreviewReceipts.has(token)) continue;
    clearTimeout(receipt.expiryTimer);
    previewReceipts.delete(token);
  }
}

interface ReceiptBatchState {
  completed: boolean;
  safeToRelease: boolean;
}

async function withReservedPreviewReceipts<T>(
  requests: unknown[],
  state: ReceiptBatchState,
  operation: () => Promise<T>,
): Promise<T> {
  const owner = Symbol("patch receipt batch");
  const tokens = requests.flatMap((request) => {
    const token = (request as PatchBatchRequest).previewReceipt;
    return typeof token === "string" ? [token] : [];
  });
  const sessionId = receiptSessionId();
  const receipts = tokens.map(
    (token) => [token, previewReceipts.get(token)] as const,
  );
  if (
    receipts.some(([, receipt]) => receipt && receipt.sessionId !== sessionId)
  )
    throw receiptError(
      "preview_receipt_session_mismatch",
      "Preview receipt belongs to a different MCP session",
    );
  if (
    new Set(tokens).size !== tokens.length ||
    tokens.some((token) => reservedPreviewReceipts.has(token))
  )
    throw receiptError(
      "preview_receipt_reserved",
      "Preview receipt is already reserved by an active batch",
    );
  for (const token of tokens) reservedPreviewReceipts.set(token, owner);
  try {
    return await previewReservation.run(owner, operation);
  } finally {
    for (const [token, receipt] of receipts) {
      let reusable = state.safeToRelease && !state.completed;
      if (receipt && reusable) {
        try {
          reusable = await patchSignals.run(
            undefined,
            async () =>
              sha256(await readText(receipt.filePath)) === receipt.sourceSha256,
          );
        } catch {
          reusable = false;
        }
      }
      if (!reusable && receipt) {
        clearTimeout(receipt.expiryTimer);
        previewReceipts.delete(token);
      }
      reservedPreviewReceipts.delete(token);
    }
  }
}

function expirePreviewReceipt(token: string): void {
  previewReceipts.delete(token);
  expiredPreviewReceipts.add(token);
  if (expiredPreviewReceipts.size > 1024) {
    const oldest = expiredPreviewReceipts.values().next().value;
    if (oldest) expiredPreviewReceipts.delete(oldest);
  }
}

function receiptError(code: string, message: string): Error {
  return Object.assign(new Error(message), {
    code,
    retryable: true,
    suggestedNextCall: "file_hash then file_patch with preview=true",
  });
}

function previewPayloadBytes(
  sessionId: string,
  candidate: string,
  operations: PreviewReceipt["normalizedOperations"],
): number {
  const candidateBytes = Buffer.byteLength(candidate);
  const payloadBytes =
    candidateBytes + Buffer.byteLength(JSON.stringify(operations));
  const outstanding = [...previewReceipts.values()].filter(
    (receipt) => receipt.sessionId === sessionId,
  );
  const retainedBytes = outstanding.reduce(
    (total, receipt) => total + receipt.payloadBytes,
    0,
  );
  if (
    candidateBytes > MAX_PREVIEW_CANDIDATE_BYTES ||
    outstanding.length >= MAX_PREVIEW_SESSION_RECEIPTS ||
    retainedBytes + payloadBytes > MAX_PREVIEW_SESSION_BYTES
  )
    throw Object.assign(
      new Error(
        "Preview receipt storage limit exceeded; narrow the patch or commit/discard outstanding previews",
      ),
      { code: "preview_receipt_limit", retryable: true },
    );
  return payloadBytes;
}

async function validatePreviewReceipt(filePath: string, token: string) {
  if (
    reservedPreviewReceipts.has(token) &&
    reservedPreviewReceipts.get(token) !== previewReservation.getStore()
  )
    throw receiptError(
      "preview_receipt_reserved",
      "Preview receipt is already reserved by an active batch",
    );
  const receipt = previewReceipts.get(token);
  if (!receipt)
    throw receiptError(
      expiredPreviewReceipts.has(token)
        ? "preview_receipt_expired"
        : "preview_receipt_unknown",
      expiredPreviewReceipts.has(token)
        ? "Preview receipt has expired; preview the patch again"
        : "Preview receipt is unknown or has already been used",
    );
  if (receipt.expiresAt < Date.now()) {
    previewReceipts.delete(token);
    clearTimeout(receipt.expiryTimer);
    throw receiptError(
      "preview_receipt_expired",
      "Preview receipt has expired; preview the patch again",
    );
  }
  if (receipt.filePath !== filePath)
    throw receiptError(
      "preview_receipt_file_mismatch",
      "Preview receipt does not belong to this file",
    );
  if (receipt.sessionId !== receiptSessionId())
    throw receiptError(
      "preview_receipt_session_mismatch",
      "Preview receipt belongs to a different MCP session",
    );
  const workspace = currentWorkspace();
  const currentBinding = workspace
    ? {
        dirtyOverlayId: workspace.dirtyOverlayId,
        repositoryId: workspace.repositoryId,
        revisionId: workspace.selectedRevision.revisionId,
        storageDomainId: workspace.storageDomain.domainId,
        workspaceId: workspace.workspaceId,
      }
    : null;
  if (
    JSON.stringify(receipt.workspaceBinding) !== JSON.stringify(currentBinding)
  )
    throw receiptError(
      "preview_receipt_workspace_changed",
      "Preview receipt belongs to a different workspace or revision",
    );
  const config = await currentConfig();
  if (
    receipt.generation !== config.generation ||
    receipt.configurationIdentity !== previewConfigurationIdentity(config)
  )
    throw receiptError(
      "preview_receipt_configuration_changed",
      "Preview receipt is stale because configuration changed",
    );
  await resolveWritablePath(filePath);
  const source = await readText(filePath);
  const actual = sha256(source);
  verifyExpectedHash(receipt.sourceSha256, actual);
  if (sha256(receipt.candidate) !== receipt.candidateSha256)
    throw receiptError(
      "preview_receipt_integrity",
      "Preview receipt candidate integrity check failed",
    );
  return receipt;
}

function createSqlBinding(
  capabilities: FileCapabilities,
  options: Readonly<SqlAssistanceOptions> | undefined,
  defaults: SqlAssistanceOptions,
): PatchSqlBinding | undefined {
  if (capabilities.language !== "sql") {
    if (options !== undefined)
      throw Object.assign(
        new Error("SQL assistance applies only to SQL files"),
        {
          code: "sql_assistance_not_applicable",
          retryable: true,
        },
      );
    return undefined;
  }
  const snapshot = Object.freeze({ ...defaults });
  return {
    options,
    defaults: snapshot,
    resolved: resolveSqlAssistanceOptions(options, snapshot),
  };
}

async function evaluatePatchSql(
  source: string,
  binding?: PatchSqlBinding,
): Promise<SqlPatchDecision | undefined> {
  if (!binding) return undefined;
  const decision = await evaluateSqlCandidate({
    source,
    options: binding.options,
    defaults: binding.defaults,
    signal: patchSignals.getStore(),
  });
  if (!decision.allowed)
    throw Object.assign(
      new Error(
        "SQL validation rejected this candidate under the required policy",
      ),
      {
        code: "sql_validation_rejected",
        details: { sql: decision },
        retryable: true,
        suggestedNextCall:
          "Review SQL diagnostics or preview a guarded patch with sql.policy='skip'",
      },
    );
  return decision;
}

function verifyReceiptSql(receipt: PreviewReceipt, request: PatchBatchRequest) {
  if (request.sql === undefined) return;
  const supplied = resolveSqlAssistanceOptions(
    request.sql,
    receipt.sqlBinding?.defaults,
  );
  if (
    !receipt.sqlBinding ||
    JSON.stringify(supplied) !== JSON.stringify(receipt.sqlBinding.resolved)
  )
    throw receiptError(
      "preview_receipt_sql_changed",
      "SQL assistance policy or variant changed; preview the patch again",
    );
}

async function createPatchContext(
  filePath: string,
  request: PatchBatchRequest,
): Promise<PatchContext> {
  const sqlOptions =
    request.sql === undefined ? undefined : Object.freeze({ ...request.sql });
  const original = await readText(filePath);
  const actual = sha256(original);
  await requireExpectedHash(request.expectedSha256, "file_patch");
  verifyExpectedHash(request.expectedSha256, actual);
  const capabilities = await inspectFileCapabilities(filePath);
  const sqlBinding = createSqlBinding(
    capabilities,
    sqlOptions,
    (await currentConfig()).files.patch.sql ?? {},
  );
  return {
    actual,
    sqlBinding,
    aiderBlocks: request.aiderBlocks ?? [],
    astRules: request.astRules ?? [],
    capabilities,
    filePath,
    language: capabilities.language,
    mode: (await lstat(filePath)).mode,
    original,
    request,
    signal: patchSignals.getStore(),
  };
}

async function patchPreview(
  context: PatchContext,
  candidate: string,
  metadata: PreviewMetadata,
  sqlDecision?: SqlPatchDecision,
) {
  const config = await currentConfig();
  const receipt = randomUUID();
  const expiresAt = Date.now() + PREVIEW_RECEIPT_TTL_MS;
  const sessionId = receiptSessionId();
  const normalizedOperations = structuredClone({
    aiderBlocks: context.request.aiderBlocks,
    astRules: context.request.astRules,
    chattr: context.request.chattr,
    patchStrategy: context.request.patchStrategy,
    sql: context.sqlBinding?.options,
  });
  const payloadBytes = previewPayloadBytes(
    sessionId,
    candidate,
    normalizedOperations,
  );
  const expiryTimer = setTimeout(
    expirePreviewReceipt.bind(undefined, receipt),
    PREVIEW_RECEIPT_TTL_MS,
  );
  expiryTimer.unref?.();
  previewReceipts.set(receipt, {
    candidate,
    candidateSha256: sha256(candidate),
    chattr: normalizedOperations.chattr,
    configurationIdentity: previewConfigurationIdentity(config),
    sqlBinding: context.sqlBinding,
    sqlDecision: sqlDecision ? structuredClone(sqlDecision) : undefined,
    expiresAt,
    expiryTimer,
    filePath: context.filePath,
    generation: config.generation,
    metadata,
    normalizedOperations,
    payloadBytes,
    sessionId,
    sourceSha256: context.actual,
    workspaceBinding: currentWorkspace()
      ? {
          dirtyOverlayId: currentWorkspace()?.dirtyOverlayId ?? null,
          repositoryId: currentWorkspace()?.repositoryId ?? "",
          revisionId: currentWorkspace()?.selectedRevision.revisionId ?? "",
          storageDomainId: currentWorkspace()?.storageDomain.domainId ?? "",
          workspaceId: currentWorkspace()?.workspaceId ?? "",
        }
      : null,
  });
  return {
    changed: candidate !== context.original,
    ...patchChanges(
      resultPathFor(context.filePath),
      context.original,
      candidate,
      context.request.diff,
    ),
    filePath: resultPathFor(context.filePath),
    matches: metadata.matches,
    matchMethods: metadata.matchMethods,
    operations: metadata.operations,
    preview: true,
    previewReceipt: receipt,
    receiptExpiresAt: new Date(expiresAt).toISOString(),
    sha256: sha256(candidate),
    strategy: metadata.strategy,
    ...(sqlDecision ? { sql: structuredClone(sqlDecision) } : {}),
  };
}

async function prepareStrategyPatch(context: PatchContext) {
  const strategy = context.request.patchStrategy;
  const prepared = await patchStrategyAdapter(strategy).prepare(context);
  await validateStructuredCandidate(context.capabilities, prepared.candidate);
  return {
    candidate: prepared.candidate,
    metadata: prepared.metadata,
    sql: await evaluatePatchSql(prepared.candidate, context.sqlBinding),
  };
}

async function formatCandidate(
  filePath: string,
  candidate: string,
  capabilities: FileCapabilities,
  binding?: PatchSqlBinding,
  previousSql?: SqlPatchDecision,
) {
  const formatted = await formatContent(filePath, candidate);
  await validateStructuredCandidate(capabilities, formatted);
  const sql =
    formatted === candidate && previousSql
      ? previousSql
      : await evaluatePatchSql(formatted, binding);
  return { candidate: formatted, sql };
}

async function applyLockedPatch(
  filePath: string,
  request: PatchBatchRequest,
  beforeReplace?: () => Promise<void>,
) {
  if (request.previewReceipt)
    return applyPreparedPatch(
      filePath,
      request,
      await preflightPatchBatch(filePath, request),
    );
  const context = await createPatchContext(filePath, request);
  const prepared = await prepareStrategyPatch(context);
  if (request.preview)
    return patchPreview(
      context,
      prepared.candidate,
      prepared.metadata,
      prepared.sql,
    );
  const formatted = await formatCandidate(
    filePath,
    prepared.candidate,
    context.capabilities,
    context.sqlBinding,
    prepared.sql,
  );
  const candidate = formatted.candidate;
  const changes = patchChanges(
    resultPathFor(filePath),
    context.original,
    candidate,
    request.diff,
  );
  await commit(
    filePath,
    candidate,
    context.mode,
    context.actual,
    request.chattr,
    true,
    beforeReplace,
  );
  return {
    ...prepared.metadata,
    ...changes,
    filePath: resultPathFor(filePath),
    preview: false,
    sha256: sha256(candidate),
    ...(formatted.sql ? { sql: formatted.sql } : {}),
  };
}

async function applyPatchBatch(
  filePath: string,
  request: PatchBatchRequest,
): Promise<Record<string, unknown>> {
  return withFencedFileLock(filePath, (lease) =>
    applyLockedPatch(filePath, request, () => lease.fence()),
  );
}

export async function patchFile(
  request: PatchRequest,
): Promise<Record<string, unknown>> {
  request = structuredClone(request);
  const batchRequest: PatchBatchRequest = {
    aiderBlocks: request.aiderBlock ? [request.aiderBlock] : undefined,
    astRules: request.astRule ? [request.astRule] : undefined,
    diff: request.diff,
    expectedSha256: request.expectedSha256,
    patchStrategy: request.patchStrategy,
    preview: request.preview,
    sql: request.sql,
  };
  const filePath = await resolveWritablePath(request.filePath);
  return applyPatchBatch(filePath, batchRequest);
}

interface PreparedPatch {
  candidate?: string;
  chattr?: FileChattr;
  diffRequested?: boolean;
  formatted?: Awaited<ReturnType<typeof formatCandidate>>;
  mode?: number;
  original?: string;
  previewResult?: Record<string, unknown>;
  receiptToken?: string;
  result?: Record<string, unknown>;
  sourceSha256?: string;
  sqlBinding?: PatchSqlBinding;
  sqlDecision?: SqlPatchDecision;
}

async function preflightPatchBatch(
  filePath: string,
  request: PatchBatchRequest,
): Promise<PreparedPatch> {
  if (request.preview)
    return { previewResult: await applyLockedPatch(filePath, request) };
  if (request.previewReceipt) {
    const receipt = await validatePreviewReceipt(
      filePath,
      request.previewReceipt,
    );
    verifyReceiptSql(receipt, request);
    await requireExpectedHash(request.expectedSha256, "file_patch");
    verifyExpectedHash(request.expectedSha256, receipt.sourceSha256);
    const original = await readText(filePath);
    verifyExpectedHash(receipt.sourceSha256, sha256(original));
    return {
      candidate: receipt.candidate,
      chattr: receipt.chattr,
      diffRequested: request.diff === true,
      mode: (await lstat(filePath)).mode,
      original,
      receiptToken: request.previewReceipt,
      sqlBinding: receipt.sqlBinding,
      sqlDecision: receipt.sqlDecision
        ? structuredClone(receipt.sqlDecision)
        : undefined,
      result: {
        filePath: resultPathFor(filePath),
        matches: receipt.metadata.matches,
        matchMethods: receipt.metadata.matchMethods,
        operations: receipt.metadata.operations,
        preview: false,
        receiptCommitted: true,
        sha256: receipt.candidateSha256,
        strategy: receipt.metadata.strategy,
      },
      sourceSha256: receipt.sourceSha256,
    };
  }

  const context = await createPatchContext(filePath, request);
  const prepared = await prepareStrategyPatch(context);
  return {
    candidate: prepared.candidate,
    chattr: request.chattr,
    diffRequested: request.diff === true,
    mode: context.mode,
    original: context.original,
    sqlBinding: context.sqlBinding,
    sqlDecision: prepared.sql,
    result: {
      ...prepared.metadata,
      filePath: resultPathFor(filePath),
      preview: false,
      sha256: sha256(prepared.candidate),
    },
    sourceSha256: context.actual,
  };
}

async function formatPreparedCandidate(
  filePath: string,
  candidate: string,
  prepared: PreparedPatch,
) {
  return formatCandidate(
    filePath,
    candidate,
    await inspectFileCapabilities(filePath),
    prepared.sqlBinding,
    // A receipt crosses operations and must recheck the current validator.
    prepared.receiptToken ? undefined : prepared.sqlDecision,
  );
}

async function applyPreparedPatch(
  filePath: string,
  _request: PatchBatchRequest,
  prepared: PreparedPatch,
  beforeReplace?: () => Promise<void>,
): Promise<Record<string, unknown>> {
  if (prepared.previewResult) return prepared.previewResult;
  if (
    prepared.candidate === undefined ||
    prepared.mode === undefined ||
    !prepared.result ||
    prepared.sourceSha256 === undefined
  )
    throw new Error("Patch batch preflight did not produce a commit candidate");
  const formatted =
    prepared.formatted ??
    (await formatPreparedCandidate(filePath, prepared.candidate, prepared));
  const candidate = formatted.candidate;
  if (
    prepared.receiptToken &&
    JSON.stringify(formatted.sql?.validation.validator) !==
      JSON.stringify(prepared.sqlDecision?.validation.validator)
  )
    throw receiptError(
      "preview_receipt_sql_changed",
      "SQL validator identity changed; preview the patch again",
    );
  if (prepared.receiptToken)
    await validatePreviewReceipt(filePath, prepared.receiptToken);
  const changes =
    prepared.original === undefined
      ? {}
      : patchChanges(
          resultPathFor(filePath),
          prepared.original,
          candidate,
          prepared.diffRequested,
        );
  await commit(
    filePath,
    candidate,
    prepared.mode,
    prepared.sourceSha256,
    prepared.chattr,
    true,
    beforeReplace,
  );
  return {
    ...prepared.result,
    ...changes,
    sha256: sha256(candidate),
    ...(formatted.sql ? { sql: structuredClone(formatted.sql) } : {}),
  };
}

interface PreparedWrite {
  actual?: string;
  content: string;
  existing: boolean;
  mode?: number;
}

function preparedCandidateSha256(prepared: unknown): string | null {
  const patch = prepared as Partial<PreparedPatch>;
  const candidate = patch.formatted?.candidate ?? patch.candidate;
  if (typeof candidate === "string") return sha256(candidate);
  const content = (prepared as Partial<PreparedWrite>).content;
  return typeof content === "string" ? sha256(content) : null;
}

async function preflightFileWrite(
  filePath: string,
  request: FileWriteRequest,
  fence?: () => Promise<void>,
): Promise<PreparedWrite> {
  validateFileChattr(request.chattr);
  if (sourceParserPackOmitted(filePath)) {
    throw Object.assign(
      new Error(
        "The selected language profile does not load the source parser",
      ),
      { code: "write_strategy_unsupported", retryable: false },
    );
  }
  const existing = await optionalContent(filePath);
  let actual: string | undefined;
  let mode: number | undefined;
  if (existing !== undefined) {
    await requireExpectedHash(request.expectedSha256, "file_write overwrite");
    actual = sha256(existing);
    verifyExpectedHash(request.expectedSha256, actual);
    const capabilities = await inspectFileCapabilities(filePath);
    if (capabilities.effective.patch.includes("ast"))
      throw new Error(
        "REJECTED: structurally rewritable existing files require file_patch with patchStrategy 'ast'",
      );
    mode = (await lstat(filePath)).mode;
  }
  const createdDirectories: string[] = [];
  let primaryFailure: unknown;
  try {
    await ensureParentDirectories(filePath, createdDirectories, async () => {
      patchSignals.getStore()?.throwIfAborted();
      await fence?.();
    });
    return {
      actual,
      content: await formatContent(filePath, request.content),
      existing: existing !== undefined,
      mode,
    };
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    try {
      await removeCreatedDirectories(createdDirectories);
    } catch (cleanupError) {
      throw Object.assign(
        new AggregateError(
          [primaryFailure, cleanupError],
          "File write preflight failed and parent cleanup was incomplete",
        ),
        {
          details: { affectedPaths: createdDirectories },
        },
      );
    }
  }
}

interface ResolvedBatchEntry<T> {
  inputPath: string;
  request: T;
  resolvedPath: string;
}

type BatchFileSnapshot =
  | undefined
  | {
      chattr: Awaited<ReturnType<typeof resultingFileChattr>>;
      content: string;
      mode: number;
    };

type BatchStaging<T, Prepared> = (
  entries: readonly ResolvedBatchEntry<T>[],
  snapshots: ReadonlyMap<string, BatchFileSnapshot>,
  prepared: readonly Prepared[],
) => Promise<void>;

const formatPatchBatch: BatchStaging<PatchBatchRequest, PreparedPatch> = async (
  entries,
  snapshots,
  prepared,
) => {
  const signal = patchSignals.getStore();
  for (const [index, { request, resolvedPath }] of entries.entries()) {
    if (request.preview) continue;
    signal?.throwIfAborted();
    const patch = prepared[index];
    const snapshot = snapshots.get(resolvedPath);
    if (
      !snapshot ||
      patch?.candidate === undefined ||
      patch.sourceSha256 === undefined
    )
      throw new Error("Patch formatting requires a preflighted snapshot");
    verifyExpectedHash(patch.sourceSha256, sha256(snapshot.content));
    // Recovery must recognize the exact replacement even if the process
    // stops between rename and recording the committed hash.
    patch.formatted = await formatPreparedCandidate(
      resolvedPath,
      patch.candidate,
      patch,
    );
  }
};

interface CommittedBatchEntry {
  resolvedPath: string;
  result: Record<string, unknown>;
}

async function optionalContent(filePath: string): Promise<string | undefined> {
  try {
    return await readText(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function captureBatchSnapshots<T>(
  entries: ResolvedBatchEntry<T>[],
): Promise<Map<string, BatchFileSnapshot>> {
  const snapshots = new Map<string, BatchFileSnapshot>();
  for (const { resolvedPath } of entries) {
    const content = await optionalContent(resolvedPath);
    snapshots.set(
      resolvedPath,
      content === undefined
        ? undefined
        : {
            chattr: await resultingFileChattr(resolvedPath),
            content,
            mode: (await lstat(resolvedPath)).mode,
          },
    );
  }
  return snapshots;
}

function discardPreparedPreviews<Prepared>(prepared: Prepared[]): void {
  for (const item of prepared) {
    const token = (item as PreparedPatch).previewResult?.previewReceipt;
    if (typeof token !== "string") continue;
    const receipt = previewReceipts.get(token);
    if (receipt) clearTimeout(receipt.expiryTimer);
    previewReceipts.delete(token);
  }
}

async function prepareFileBatch<T, Prepared>(
  entries: ResolvedBatchEntry<T>[],
  preflight: (filePath: string, request: T) => Promise<Prepared>,
  snapshots: ReadonlyMap<string, BatchFileSnapshot>,
  stage?: BatchStaging<T, Prepared>,
): Promise<Prepared[]> {
  const prepared: Prepared[] = [];
  try {
    for (const { request, resolvedPath } of entries)
      prepared.push(await preflight(resolvedPath, request));
    if (stage) await stage(entries, snapshots, prepared);
    return prepared;
  } catch (error) {
    discardPreparedPreviews(prepared);
    throw error;
  }
}

async function rollbackFileBatch(
  committed: CommittedBatchEntry[],
  snapshots: Map<string, BatchFileSnapshot>,
  fence: () => Promise<void>,
): Promise<void> {
  const failures: unknown[] = [];
  const affectedPaths: string[] = [];
  for (const { resolvedPath, result } of committed.reverse()) {
    const snapshot = snapshots.get(resolvedPath);
    try {
      await fence();
      if (snapshot) {
        await commit(
          resolvedPath,
          snapshot.content,
          process.platform === "win32" ? undefined : snapshot.mode,
          String(result.sha256),
          process.platform === "win32"
            ? { chmod: snapshot.chattr.chmod }
            : snapshot.chattr,
          true,
          fence,
        );
        continue;
      }
      verifyExpectedHash(
        String(result.sha256),
        sha256(await readText(resolvedPath)),
      );
      await fence();
      await unlink(resolvedPath);
      const createdDirectories = result.createdDirectories;
      if (Array.isArray(createdDirectories))
        await removeCreatedDirectories(createdDirectories);
    } catch (error) {
      affectedPaths.push(resolvedPath);
      failures.push(
        Object.assign(new Error("File rollback failed", { cause: error }), {
          details: { affectedPaths: [resolvedPath] },
        }),
      );
    }
  }
  if (failures.length > 0)
    throw Object.assign(
      new AggregateError(failures, "Mutation rollback requires recovery"),
      {
        details: { affectedPaths },
      },
    );
}

async function executeReservedFileBatch<T, Prepared>(
  tool: "file_patch" | "file_write",
  entries: ResolvedBatchEntry<T>[],
  handler: (
    filePath: string,
    request: T,
    prepared: Prepared,
    beforeReplace: () => Promise<void>,
  ) => Promise<Record<string, unknown>>,
  preflight: (
    filePath: string,
    request: T,
    fence: () => Promise<void>,
  ) => Promise<Prepared>,
  mutates: (request: T) => boolean,
  fence: () => Promise<void>,
  signal: AbortSignal | undefined,
  receiptState: ReceiptBatchState,
  stage?: BatchStaging<T, Prepared>,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  await using durableSnapshots = new FileSnapshotCollection();
  const snapshots = await captureBatchSnapshots(entries);
  const prepared = await prepareFileBatch(
    entries,
    (filePath, request) => preflight(filePath, request, fence),
    snapshots,
    stage,
  );
  const files: Record<string, unknown> = {};
  const committed: CommittedBatchEntry[] = [];
  const workspace = currentWorkspace() ?? null;
  const plannedEntries = entries.filter((entry) => mutates(entry.request));
  for (const entry of plannedEntries) {
    const snapshot = snapshots.get(entry.resolvedPath);
    if (!snapshot) continue;
    const durable = await stageFileSnapshot(entry.resolvedPath, signal);
    durableSnapshots.set(entry.resolvedPath, durable);
    verifyExpectedHash(sha256(snapshot.content), durable.sha256);
  }
  const sourcePlan = plannedEntries.map((entry) => {
    const entryIndex = entries.indexOf(entry);
    const snapshot = snapshots.get(entry.resolvedPath);
    return {
      candidateSha256: preparedCandidateSha256(prepared[entryIndex]),
      filePath: entry.resolvedPath,
      sourceContentBase64: null,
      sourceBlob: durableSnapshots.get(entry.resolvedPath)?.sourceBlob ?? null,
      sourceGid:
        process.platform === "win32"
          ? null
          : (snapshot?.chattr.chown.gid ?? null),
      sourceMode: snapshot?.mode ?? null,
      sourceSha256: snapshot ? sha256(snapshot.content) : null,
      sourceUid:
        process.platform === "win32"
          ? null
          : (snapshot?.chattr.chown.uid ?? null),
    };
  });
  const operationId = workspace
    ? mutationOperationId({
        files: sourcePlan,
        nonce: randomUUID(),
        storageDomainId: workspace.storageDomain.domainId,
        workspaceId: workspace.workspaceId,
      })
    : randomUUID();
  let began = false;
  try {
    signal?.throwIfAborted();
    if (plannedEntries.length > 0) {
      receiptState.safeToRelease = false;
      durableSnapshots.disposable = false;
      await beginMutation({
        files: sourcePlan,
        operationId,
        tool,
        workspace,
      });
      began = true;
      await durableSnapshots.verify(signal);
    }
    for (const [index, { request, resolvedPath }] of entries.entries()) {
      signal?.throwIfAborted();
      if (mutates(request)) await fence();
      const result = await handler(
        resolvedPath,
        request,
        prepared[index] as Prepared,
        async () => {
          signal?.throwIfAborted();
          await fence();
        },
      );
      files[resultPathFor(resolvedPath)] = displayResult(result);
      if (mutates(request)) {
        committed.push({ resolvedPath, result });
        if (typeof result.sha256 !== "string")
          throw new Error("Committed mutation did not report its SHA-256");
        await recordMutationCommit(operationId, {
          filePath: resolvedPath,
          sha256: result.sha256,
        });
      }
    }
    const commits = committed.map(({ resolvedPath, result }) => ({
      filePath: resolvedPath,
      sha256: String(result.sha256),
    }));
    signal?.throwIfAborted();
    const intelligenceRefresh =
      began && commits.length > 0
        ? await completeMutation(operationId, commits)
        : null;
    durableSnapshots.disposable = true;
    receiptState.completed = true;
    return intelligenceRefresh ? { files, intelligenceRefresh } : { files };
  } catch (error) {
    discardPreparedPreviews(prepared);
    if (began) await ignoreFailure(failMutation(operationId, error));
    try {
      await patchSignals.run(undefined, () =>
        rollbackFileBatch(committed, snapshots, fence),
      );
      if (began) {
        await recordMutationRollback(operationId);
        durableSnapshots.disposable = true;
      }
      // A failed begin can leave an uncertain journal even without file commits.
      receiptState.safeToRelease = began || receiptState.safeToRelease;
    } catch (rollbackError) {
      throw Object.assign(
        new AggregateError(
          [error, rollbackError],
          "Mutation failed and rollback requires recovery",
        ),
        {
          details: {
            affectedPaths: committed.map(({ resolvedPath }) => resolvedPath),
          },
        },
      );
    }
    throw error;
  }
}

async function processFileBatch<T, Prepared>(
  tool: "file_patch" | "file_write",
  requests: Record<string, T>,
  handler: (
    filePath: string,
    request: T,
    prepared: Prepared,
    beforeReplace: () => Promise<void>,
  ) => Promise<Record<string, unknown>>,
  preflight: (
    filePath: string,
    request: T,
    fence: () => Promise<void>,
  ) => Promise<Prepared>,
  mutates: (request: T) => boolean,
  requiresSharedCoordination: (request: T) => boolean,
  options: FileLockOptions = {},
  stage?: BatchStaging<T, Prepared>,
): Promise<Record<string, unknown>> {
  options.signal?.throwIfAborted();
  const entries = Object.entries(structuredClone(requests));
  if (entries.length < 1 || entries.length > FILE_READ_MAX_BATCH)
    throw new Error(
      `${tool} requires between 1 and ${FILE_READ_MAX_BATCH} files`,
    );
  const resolvedEntries = await Promise.all(
    entries.map(async ([inputPath, request]) => ({
      inputPath,
      request,
      resolvedPath: await resolveWritablePath(inputPath),
    })),
  );
  const seenTargets = new Set<string>();
  for (const { resolvedPath } of resolvedEntries) {
    if (seenTargets.has(resolvedPath))
      throw Object.assign(
        new Error(`${tool} target appears more than once: ${resolvedPath}`),
        { code: "duplicate_target", retryable: false },
      );
    seenTargets.add(resolvedPath);
  }
  const receiptState: ReceiptBatchState = {
    completed: false,
    safeToRelease: true,
  };
  return withFencedFileLocks(
    resolvedEntries.map(({ resolvedPath }) => resolvedPath),
    (leases: readonly FileLockLease[]) =>
      withReservedPreviewReceipts(
        resolvedEntries.map(({ request }) => request),
        receiptState,
        () =>
          executeReservedFileBatch(
            tool,
            resolvedEntries,
            handler,
            preflight,
            mutates,
            async () => {
              for (const lease of leases) await lease.fence();
            },
            options.signal,
            receiptState,
            stage,
          ),
      ),
    {
      ...options,
      deadline: options.deadline ?? Date.now() + 10_000,
      requireSharedCoordination:
        entries.some(
          ([, request]) =>
            mutates(request) && requiresSharedCoordination(request),
        ) || options.requireSharedCoordination,
      onReleaseError: () => {
        process.stderr.write("ast-mcp: file lock cleanup failed\n");
      },
    },
  );
}

/**
 * A single unformatted replacement can skip queued admission and a rollback
 * journal. Contended or ineligible requests use the normal mutation batch.
 */
export async function tryPatchWithoutAdmission(
  requests: PatchBatch,
  signal: AbortSignal | undefined,
  fallback?: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown> | undefined> {
  const config = await currentConfig();
  if (config.safety.mutationLock !== false || config.formatting.enabled)
    return undefined;
  const entries = Object.entries(requests);
  if (entries.length !== 1) return undefined;
  const [inputPath, request] = entries[0]!;
  const receipt = request.previewReceipt
    ? previewReceipts.get(request.previewReceipt)
    : undefined;
  if (
    request.preview ||
    request.chattr ||
    request.sql ||
    receipt?.chattr ||
    receipt?.sqlBinding
  )
    return undefined;
  const filePath = await resolveWritablePath(inputPath);
  const metadata = await lstat(filePath).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
  if (!metadata?.isFile()) return undefined;

  return patchSignals.run(signal, () =>
    tryUnindexedPatchPublication(
      filePath,
      signal,
      async (checkoutFence) => {
        let entered = false;
        try {
          return await withFencedFileLock(
            filePath,
            async (fileLease) => {
              entered = true;
              const receiptState: ReceiptBatchState = {
                completed: false,
                safeToRelease: true,
              };
              return withReservedPreviewReceipts(
                [request],
                receiptState,
                async () => {
                  const prepared = await preflightPatchBatch(filePath, request);
                  const result = await applyPreparedPatch(
                    filePath,
                    request,
                    prepared,
                    async () => {
                      signal?.throwIfAborted();
                      await checkoutFence();
                      await fileLease.fence();
                    },
                  );
                  receiptState.completed = true;
                  return {
                    files: { [resultPathFor(filePath)]: displayResult(result) },
                  };
                },
              );
            },
            { signal, tryOnly: true },
          );
        } catch (error) {
          if (!entered && (error as { code?: string })?.code === "lock_busy")
            return undefined;
          throw error;
        }
      },
      fallback,
    ),
  );
}

export async function patchFiles(
  requests: PatchBatch,
  options: FileLockOptions = {},
): Promise<Record<string, unknown>> {
  return patchSignals.run(options.signal, () =>
    processFileBatch(
      "file_patch",
      requests,
      applyPreparedPatch,
      preflightPatchBatch,
      (request) => request.preview !== true,
      (request) =>
        publishesSharedFileAttributes(request.chattr) ||
        publishesSharedFileAttributes(
          request.previewReceipt
            ? previewReceipts.get(request.previewReceipt)?.chattr
            : undefined,
        ),
      options,
      formatPatchBatch,
    ),
  );
}

async function writeFileResolved(
  args: {
    chattr?: FileChattr;
    filePath: string;
    content: string;
    expectedSha256?: string;
  },
  prepared?: PreparedWrite,
  beforeReplace?: () => Promise<void>,
): Promise<Record<string, unknown>> {
  const candidate =
    prepared ?? (await preflightFileWrite(args.filePath, args, beforeReplace));
  const committed = await commit(
    args.filePath,
    candidate.content,
    candidate.mode,
    candidate.actual,
    args.chattr,
    true,
    beforeReplace,
  );
  return {
    chattr: committed.chattr,
    created: !candidate.existing,
    createdDirectories: committed.createdDirectories,
    filePath: resultPathFor(args.filePath),
    sha256: committed.sha256,
  };
}

export async function writeFileSafely(args: {
  chattr?: FileChattr;
  filePath: string;
  content: string;
  expectedSha256?: string;
}): Promise<Record<string, unknown>> {
  const filePath = await resolveWritablePath(args.filePath);
  return withFencedFileLock(
    filePath,
    async (lease) =>
      displayResult(
        await writeFileResolved({ ...args, filePath }, undefined, () =>
          lease.fence(),
        ),
      ),
    {
      requireSharedCoordination: publishesSharedFileAttributes(args.chattr),
      validateTemporaryScope: canCreatePrivateMutationPath,
    },
  );
}

export async function writeFilesSafely(
  requests: FileWriteBatch,
  options: FileLockOptions = {},
): Promise<Record<string, unknown>> {
  return patchSignals.run(options.signal, () =>
    processFileBatch(
      "file_write",
      requests,
      (filePath, request, prepared, beforeReplace) =>
        writeFileResolved(
          {
            chattr: request.chattr,
            content: request.content,
            expectedSha256: request.expectedSha256,
            filePath,
          },
          prepared,
          beforeReplace,
        ),
      preflightFileWrite,
      () => true,
      (request) => publishesSharedFileAttributes(request.chattr),
      { ...options, validateTemporaryScope: canCreatePrivateMutationPath },
    ),
  );
}
