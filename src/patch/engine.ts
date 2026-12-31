import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  open,
  type FileHandle,
  rename,
  unlink,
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
import { displayPath, resultPathFor } from "../runtime/display-path";
import { markFailure } from "../runtime/failure-origin";
import {
  type FileCapabilities,
  type PatchStrategyName,
  inspectPatchCapabilities,
  sourceParserPackOmitted,
  validateStructuredCandidate,
} from "../runtime/file-capabilities";
import { FILE_READ_MAX_BATCH } from "../runtime/file-read";
import {
  FILE_SNAPSHOT_MAX_BYTES,
  inspectFileSnapshot,
  readFileSnapshot,
} from "../runtime/file-snapshot";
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
import {
  resolveWritablePath,
  fileOperationRootForPath,
} from "../runtime/paths";
import { requireExpectedHash, verifyExpectedHash } from "../runtime/policy";
import { beginPressurePhase, withPressurePhase } from "../runtime/pressure";
import {
  FileSnapshotCollection,
  ignoreFailure,
  stageFileSnapshot,
  stageCandidateBlob,
  type StagedBlob,
  writeSnapshotBlob,
  syncDirectory,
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
import { patchPreparationPool } from "./strategy/worker-client";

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

interface BatchStorage {
  originals: FileSnapshotCollection;
  candidates: FileSnapshotCollection<StagedBlob>;
}
interface SourceIdentity {
  dev: number;
  ino: number;
}
interface PatchSource extends SourceIdentity {
  original: string;
  sha256: string;
  mode: number;
}

async function readText(
  filePath: string,
  tool: "file_patch" | "file_write",
  storage?: BatchStorage,
  strategy?: PatchStrategyName,
): Promise<PatchSource> {
  const signal = patchSignals.getStore();
  return withPressurePhase(tool, "read", async () => {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let original = "";
    const decode = (bytes?: Buffer) => {
      try {
        original += decoder.decode(bytes, { stream: bytes !== undefined });
      } catch {
        throw Object.assign(
          new Error("File patches require lossless UTF-8 text"),
          {
            code:
              strategy === "unified_diff"
                ? "patch_strategy_unavailable"
                : "invalid_text_encoding",
            retryable: false,
          },
        );
      }
    };
    const snapshot = storage
      ? await stageFileSnapshot(
          filePath,
          signal,
          FILE_SNAPSHOT_MAX_BYTES,
          decode,
        )
      : await readFileSnapshot(filePath, signal);
    if ("sourceBlob" in snapshot) storage!.originals.set(filePath, snapshot);
    else decode(snapshot.content);
    decode();
    const { dev, ino, mode, sha256 } = snapshot;
    return { original, sha256, dev, ino, mode };
  }).catch((error: unknown) => {
    if (tool === "file_patch") markFailure(error, "patch.read");
    throw error;
  });
}

export interface PatchRequest {
  aiderBlock?: AiderBlock;
  astRule?: AstRule;
  diff?: boolean;
  expectedSha256?: string;
  filePath: string;
  patchStrategy: PatchStrategyName;
  unifiedDiff?: string;
  preview?: boolean;
  sql?: SqlAssistanceOptions;
}

export interface PatchBatchRequest {
  aiderBlocks?: AiderBlock[];
  astRules?: AstRule[];
  chattr?: FileChattr;
  diff?: boolean;
  expectedSha256?: string;
  patchStrategy?: PatchStrategyName;
  unifiedDiff?: string;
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

async function commit(
  filePath: string,
  content: string | StagedBlob,
  mode?: number,
  expectedSha256?: string | { sha256: string; size: number },
  chattr?: FileChattr,
  beforeReplace?: () => Promise<void>,
  onReplace?: () => void,
  identity?: SourceIdentity | null,
  digest?: string,
): Promise<{
  chattr: Awaited<ReturnType<typeof resultingFileChattr>>;
  createdDirectories: string[];
  directorySyncFailed?: boolean;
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
    await beforeReplace?.();
    await revalidateWritePath(filePath);
    output = await open(next, "wx", mode);
    temporaryCreated = true;
    const handle = output;
    if (typeof content === "string")
      await handle.writeFile(content, { encoding: "utf8" });
    else await writeSnapshotBlob(content, handle, patchSignals.getStore());
    if (mode !== undefined) {
      await beforeReplace?.();
      await chmod(next, mode);
    }
    await applyFileChattr(next, chattr, beforeReplace);
    await handle.sync();
    await output.close();
    output = undefined;
    const committedChattr = await resultingFileChattr(next);
    const committedSha256 =
      typeof content === "string"
        ? (digest ?? sha256(content))
        : content.sha256;
    if (expectedSha256) {
      // A candidate may grow beyond the authorized source input limit.
      // Rollback remains bounded by its known staged length and digest.
      const actual = await inspectFileSnapshot(
        filePath,
        patchSignals.getStore(),
        typeof expectedSha256 === "string" ? undefined : expectedSha256.size,
      );
      verifyExpectedHash(
        typeof expectedSha256 === "string"
          ? expectedSha256
          : expectedSha256.sha256,
        actual.sha256,
      );
      if (
        identity &&
        (identity.dev !== actual.dev || identity.ino !== actual.ino)
      )
        throw Object.assign(
          new Error("Stale file context: source identity changed"),
          { code: "stale_or_missing_hash", retryable: true },
        );
    }
    await beforeReplace?.();
    await revalidateWritePath(filePath);
    if (identity !== undefined) {
      const current = await lstat(filePath).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        },
      );
      if (
        identity === null
          ? current !== null
          : !current ||
            current.dev !== identity.dev ||
            current.ino !== identity.ino
      )
        throw Object.assign(
          new Error("Stale file context: source identity changed"),
          { code: "stale_or_missing_hash", retryable: true },
        );
    }
    onReplace?.();
    await rename(next, filePath);
    temporaryCreated = false;
    committed = true;
    // The rename has landed; a directory-sync failure (e.g. EINVAL on some
    // FUSE/network filesystems) must not fail the write or skip rollback
    // bookkeeping. Report it on the result instead.
    let directorySyncFailed = false;
    try {
      await syncDirectory(path.dirname(filePath));
    } catch {
      directorySyncFailed = true;
    }
    return {
      chattr: committedChattr,
      createdDirectories,
      ...(directorySyncFailed ? { directorySyncFailed: true } : {}),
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
      // eslint-disable-next-line no-unsafe-finally -- Report incomplete cleanup with the original error and affected paths.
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
  let start = 0,
    offset = 0;
  while (offset < before.length && offset < after.length) {
    const newline = before.indexOf("\n", offset);
    if (
      newline === -1 ||
      !after.startsWith(before.slice(offset, newline + 1), offset)
    )
      break;
    start++;
    offset = newline + 1;
  }
  let beforeEnd = before.length,
    afterEnd = after.length;
  const lastLine = (text: string, end: number) =>
    end <= 1
      ? 0
      : text.lastIndexOf("\n", end - 1 - (text[end - 1] === "\n" ? 1 : 0)) + 1;
  while (beforeEnd > offset && afterEnd > offset) {
    const left = lastLine(before, beforeEnd),
      right = lastLine(after, afterEnd);
    if (before.slice(left, beforeEnd) !== after.slice(right, afterEnd)) break;
    beforeEnd = left;
    afterEnd = right;
  }
  return {
    start,
    removedSpan: lineTokens(before.slice(offset, beforeEnd)),
    addedSpan: lineTokens(after.slice(offset, afterEnd)),
  };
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

interface LineSpan {
  beforeStart: number;
  afterStart: number;
  removed: number;
  added: number;
  before: string[];
  after: string[];
  offset: number;
}

function visitLineHunks(
  before: string,
  after: string,
  visit: (span: LineSpan) => void,
  budgetMs = DIFF_BUDGET_MS,
): boolean {
  if (before === after) return false;
  const { start, removedSpan, addedSpan } = changedRange(before, after);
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
  const span: LineSpan = {
    beforeStart: start,
    afterStart: start,
    removed: 0,
    added: 0,
    before: removedSpan,
    after: addedSpan,
    offset: start,
  };
  if (encodingLimit || codes.size === 0) {
    span.removed = removedSpan.length;
    span.added = addedSpan.length;
    visit(span);
    return encodingLimit;
  }
  const deadline = Date.now() + budgetMs;
  // A positive Diff_Timeout enables the half-match shortcut, which can return a non-minimal diff.
  const operations = Object.assign(new DiffMatchPatch(), {
    Diff_Timeout: 0,
  }).diff_main(encodedBefore, encodedAfter, false, deadline);
  const approximate = Date.now() > deadline;
  // Encoded lines are UTF-16 units, even when adjacent codes form surrogate pairs.
  for (const [operation, text] of operations) {
    if (operation === DiffOp.Delete) span.removed += text.length;
    else if (operation === DiffOp.Insert) span.added += text.length;
    else {
      if (span.removed || span.added) visit(span);
      span.beforeStart += span.removed + text.length;
      span.afterStart += span.added + text.length;
      span.removed = span.added = 0;
    }
  }
  if (span.removed || span.added) visit(span);
  return approximate;
}

export function lineHunks(
  before: string,
  after: string,
  budgetMs = DIFF_BUDGET_MS,
): { approximate: boolean; hunks: LineHunk[] } {
  const hunks: LineHunk[] = [];
  const approximate = visitLineHunks(
    before,
    after,
    ({ beforeStart, afterStart, removed, added, before, after, offset }) => {
      hunks.push({
        beforeStart,
        afterStart,
        removed: before.slice(
          beforeStart - offset,
          beforeStart - offset + removed,
        ),
        added: after.slice(afterStart - offset, afterStart - offset + added),
      });
    },
    budgetMs,
  );
  return { approximate, hunks };
}

const DIFF_LINE_LIMIT = 200;

function renderHunk(lines: string[], span: LineSpan) {
  const range = (start: number, count: number) =>
    `${count === 0 ? start : start + 1},${count}`;
  lines.push(
    `@@ -${range(span.beforeStart, span.removed)} +${range(span.afterStart, span.added)} @@`,
  );
  const emit = (
    prefix: string,
    source: string[],
    start: number,
    count: number,
  ) => {
    for (let i = 0; i < count && lines.length <= DIFF_LINE_LIMIT; i++) {
      const line = source[start - span.offset + i]!;
      const text = line.replace(/\r?\n$/, "");
      lines.push(prefix + text);
      if (text === line) lines.push("\\ No newline at end of file");
    }
  };
  emit("-", span.before, span.beforeStart, span.removed);
  emit("+", span.after, span.afterStart, span.added);
}

function patchChanges(
  filePath: string,
  before: string,
  after: string,
  diff: boolean | undefined,
) {
  const lines =
    diff && before !== after
      ? [`--- ${filePath}`, `+++ ${filePath}`]
      : undefined;
  let added = 0,
    removed = 0,
    startLine: number | null = null;
  const approximate = visitLineHunks(before, after, (span) => {
    startLine ??= span.beforeStart + 1;
    added += span.added;
    removed += span.removed;
    if (lines && lines.length <= DIFF_LINE_LIMIT) renderHunk(lines, span);
  });
  if (lines && lines.length > DIFF_LINE_LIMIT)
    lines.splice(DIFF_LINE_LIMIT - 1, lines.length, "... diff truncated");
  return {
    changedLines: {
      added,
      removed,
      startLine,
      ...(approximate ? { approximate } : {}),
    },
    ...(diff ? { diff: lines?.join("\n") ?? "" } : {}),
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
  ownerClosed?: boolean;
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
    | "aiderBlocks"
    | "astRules"
    | "unifiedDiff"
    | "chattr"
    | "patchStrategy"
    | "sql"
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
export function clearPreviewReceipts(connection: McpServer | string): void {
  const prefix = JSON.stringify(
    typeof connection === "string" ? connection : receiptServerId(connection),
  );
  for (const [token, receipt] of previewReceipts) {
    if (!receipt.sessionId.startsWith("[" + prefix + ",")) continue;
    // In-flight mutations still own their receipts until their outcome settles.
    if (reservedPreviewReceipts.has(token)) {
      receipt.ownerClosed = true;
      continue;
    }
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
              (await inspectFileSnapshot(receipt.filePath)).sha256 ===
              receipt.sourceSha256,
          );
        } catch {
          reusable = false;
        }
      }
      if (receipt && (!reusable || receipt.ownerClosed)) {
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

async function validatePreviewReceipt(
  filePath: string,
  token: string,
  sourceSha256?: string,
) {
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
  const actual =
    sourceSha256 ??
    (await inspectFileSnapshot(filePath, patchSignals.getStore())).sha256;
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
  source: PatchSource,
): Promise<PatchContext> {
  const sqlOptions =
    request.sql === undefined ? undefined : Object.freeze({ ...request.sql });
  const { original, sha256: actual } = source;
  await requireExpectedHash(request.expectedSha256, "file_patch");
  verifyExpectedHash(request.expectedSha256, actual);
  const capabilities = await inspectPatchCapabilities(filePath, original);
  const config = await currentConfig();
  const sqlBinding = createSqlBinding(
    capabilities,
    sqlOptions,
    config.files.patch.sql ?? {},
  );
  return {
    actual,
    sqlBinding,
    aiderBlocks: request.aiderBlocks ?? [],
    astRules: request.astRules ?? [],
    unifiedDiff: request.unifiedDiff,
    target:
      request.patchStrategy === "unified_diff"
        ? displayPath(
            await fileOperationRootForPath(filePath),
            filePath,
            currentWorkspace()?.checkoutRoot,
          )
        : undefined,
    capabilities,
    filePath,
    language: capabilities.language,
    mode: source.mode,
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
    unifiedDiff: context.request.unifiedDiff,
    chattr: context.request.chattr,
    patchStrategy: context.request.patchStrategy,
    sql: context.sqlBinding?.options,
  });
  const payloadBytes = previewPayloadBytes(
    sessionId,
    candidate,
    normalizedOperations,
  );
  const candidateSha256 = sha256(candidate);
  const result = {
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
    sha256: candidateSha256,
    strategy: metadata.strategy,
    ...(sqlDecision ? { sql: structuredClone(sqlDecision) } : {}),
  };
  const payload = {
    candidate,
    candidateSha256,
    chattr: normalizedOperations.chattr,
    configurationIdentity: previewConfigurationIdentity(config),
    sqlBinding: context.sqlBinding,
    sqlDecision: sqlDecision ? structuredClone(sqlDecision) : undefined,
    expiresAt,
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
  };
  const expiryTimer = setTimeout(
    expirePreviewReceipt.bind(undefined, receipt),
    PREVIEW_RECEIPT_TTL_MS,
  );
  expiryTimer.unref?.();
  previewReceipts.set(receipt, { ...payload, expiryTimer });
  return result;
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

export async function patchFile(
  request: PatchRequest,
): Promise<Record<string, unknown>> {
  request = structuredClone(request);
  const batchRequest: PatchBatchRequest = {
    aiderBlocks: request.aiderBlock ? [request.aiderBlock] : undefined,
    astRules: request.astRule ? [request.astRule] : undefined,
    unifiedDiff: request.unifiedDiff,
    diff: request.diff,
    expectedSha256: request.expectedSha256,
    patchStrategy: request.patchStrategy,
    preview: request.preview,
    sql: request.sql,
  };
  const filePath = await resolveWritablePath(request.filePath);
  return withFencedFileLock(filePath, async (lease) =>
    applyPreparedPatch(
      filePath,
      batchRequest,
      await preflightPatchBatch(filePath, batchRequest),
      () => lease.fence(),
    ),
  );
}

interface PreparedPatch {
  candidate?: string | StagedBlob;
  candidateSha256?: string;
  chattr?: FileChattr;
  mode?: number;
  identity?: SourceIdentity;
  previewResult?: Record<string, unknown>;
  receiptToken?: string;
  result?: Record<string, unknown>;
  sourceSha256?: string;
  sqlBinding?: PatchSqlBinding;
  sqlDecision?: SqlPatchDecision;
}

// Shared by the MCP schema and both guarded publication paths. Empty arrays
// still select an operation and must not bypass exclusivity.
export function patchOperationIssue(request: PatchBatchRequest) {
  const { patchStrategy, previewReceipt, astRules, aiderBlocks, unifiedDiff } =
    request;
  const invalid = (message: string) => ({
    code: "patch_strategy_arguments",
    message,
  });
  if (previewReceipt) {
    if (
      request.preview ||
      patchStrategy !== undefined ||
      astRules !== undefined ||
      aiderBlocks !== undefined ||
      unifiedDiff !== undefined
    )
      return invalid(
        "previewReceipt commit cannot include patch operations or preview",
      );
    return;
  }
  if (!patchStrategy)
    return {
      code: "patch_strategy_required",
      message: "patchStrategy is required unless previewReceipt is supplied",
    };
  if (
    (patchStrategy !== "ast" && astRules !== undefined) ||
    (patchStrategy !== "aider_block" && aiderBlocks !== undefined) ||
    (patchStrategy !== "unified_diff" && unifiedDiff !== undefined)
  )
    return invalid("patchStrategy requires only its selected operations");
  if (
    patchStrategy === "unified_diff" &&
    (typeof unifiedDiff !== "string" || !/\S/.test(unifiedDiff))
  )
    return invalid(
      "patchStrategy 'unified_diff' requires a nonempty unifiedDiff",
    );
}

async function preflightPatchBatch(
  filePath: string,
  request: PatchBatchRequest,
  _fence?: () => Promise<void>,
  storage?: BatchStorage,
): Promise<PreparedPatch> {
  const issue = patchOperationIssue(request);
  if (issue)
    throw Object.assign(new Error(issue.message), {
      code: issue.code,
      retryable: true,
    });
  return patchPreparationPool.withSourceLane(patchSignals.getStore(), () =>
    preparePatchSource(filePath, request, storage),
  );
}

async function preparePatchSource(
  filePath: string,
  request: PatchBatchRequest,
  storage?: BatchStorage,
): Promise<PreparedPatch> {
  const source = await readText(
    filePath,
    "file_patch",
    request.preview ? undefined : storage,
    request.patchStrategy,
  );
  const identity = { dev: source.dev, ino: source.ino };
  if (request.previewReceipt) {
    const receipt = await validatePreviewReceipt(
      filePath,
      request.previewReceipt,
      source.sha256,
    );
    verifyReceiptSql(receipt, request);
    await requireExpectedHash(request.expectedSha256, "file_patch");
    verifyExpectedHash(request.expectedSha256, receipt.sourceSha256);
    return {
      candidate: receipt.candidate,
      candidateSha256: receipt.candidateSha256,
      chattr: receipt.chattr,
      mode: source.mode,
      identity,
      receiptToken: request.previewReceipt,
      sqlBinding: receipt.sqlBinding,
      sqlDecision: receipt.sqlDecision
        ? structuredClone(receipt.sqlDecision)
        : undefined,
      result: {
        ...patchChanges(
          resultPathFor(filePath),
          source.original,
          receipt.candidate,
          request.diff,
        ),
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

  const context = await createPatchContext(filePath, request, source);
  const prepared = await prepareStrategyPatch(context);
  if (request.preview)
    return {
      previewResult: await patchPreview(
        context,
        prepared.candidate,
        prepared.metadata,
        prepared.sql,
      ),
    };
  const changes = patchChanges(
    resultPathFor(filePath),
    source.original,
    prepared.candidate,
    request.diff,
  );
  const candidate = storage
    ? await stageCandidateBlob(prepared.candidate, patchSignals.getStore())
    : prepared.candidate;
  if (typeof candidate !== "string")
    storage!.candidates.set(filePath, candidate);
  return {
    candidate,
    candidateSha256:
      typeof candidate === "string" ? sha256(candidate) : candidate.sha256,
    chattr: request.chattr,
    mode: context.mode,
    identity,
    sqlBinding: context.sqlBinding,
    sqlDecision: prepared.sql,
    result: {
      ...prepared.metadata,
      ...changes,
      filePath: resultPathFor(filePath),
      preview: false,
    },
    sourceSha256: context.actual,
  };
}

async function applyPreparedPatch(
  filePath: string,
  _request: PatchBatchRequest,
  prepared: PreparedPatch,
  beforeReplace?: () => Promise<void>,
  onReplace?: () => void,
): Promise<Record<string, unknown>> {
  if (prepared.previewResult) return prepared.previewResult;
  if (
    prepared.candidate === undefined ||
    prepared.mode === undefined ||
    !prepared.result ||
    prepared.sourceSha256 === undefined
  )
    throw new Error("Patch batch preflight did not produce a commit candidate");
  const candidate = prepared.candidate;
  // A receipt crosses operations and must recheck the current SQL validator;
  // a fresh preflight already evaluated this exact candidate above.
  const sql =
    prepared.receiptToken && typeof candidate === "string"
      ? await evaluatePatchSql(candidate, prepared.sqlBinding)
      : prepared.sqlDecision;
  if (
    prepared.receiptToken &&
    JSON.stringify(sql?.validation.validator) !==
      JSON.stringify(prepared.sqlDecision?.validation.validator)
  )
    throw receiptError(
      "preview_receipt_sql_changed",
      "SQL validator identity changed; preview the patch again",
    );
  if (prepared.receiptToken)
    await validatePreviewReceipt(filePath, prepared.receiptToken);
  const committed = await commit(
    filePath,
    candidate,
    prepared.mode,
    prepared.sourceSha256,
    prepared.chattr,
    beforeReplace,
    onReplace,
    prepared.identity,
    prepared.candidateSha256,
  );
  return {
    ...prepared.result,
    sha256: committed.sha256,
    ...(committed.directorySyncFailed ? { directorySyncFailed: true } : {}),
    ...(sql ? { sql: structuredClone(sql) } : {}),
  };
}

interface PreparedWrite {
  actual?: string;
  candidateSha256: string;
  content: string;
  existing: boolean;
  mode?: number;
  identity: SourceIdentity | null;
}

async function preflightFileWrite(
  filePath: string,
  request: FileWriteRequest,
  fence?: () => Promise<void>,
  storage?: BatchStorage,
): Promise<PreparedWrite> {
  validateFileChattr(request.chattr);
  if (Buffer.byteLength(request.content) > FILE_SNAPSHOT_MAX_BYTES)
    throw Object.assign(
      new Error(
        `File write content exceeds the ${FILE_SNAPSHOT_MAX_BYTES}-byte patch/write input limit: ${filePath}`,
      ),
      {
        code: "file_too_large",
        retryable: false,
        details: {
          stage: "write",
          reason: "byte_limit",
          maxBytes: FILE_SNAPSHOT_MAX_BYTES,
        },
        suggestedNextCall: "file_write with smaller content",
      },
    );
  if (sourceParserPackOmitted(filePath)) {
    throw Object.assign(
      new Error(
        "The selected language profile does not load the source parser",
      ),
      { code: "write_strategy_unsupported", retryable: false },
    );
  }
  const existing = await optionalContent(filePath, storage);
  let actual: string | undefined;
  let mode: number | undefined;
  if (existing !== undefined) {
    await requireExpectedHash(request.expectedSha256, "file_write overwrite");
    actual = existing.sha256;
    verifyExpectedHash(request.expectedSha256, actual);
    const capabilities = await inspectPatchCapabilities(
      filePath,
      existing.original,
    );
    if (capabilities.effective.patch.includes("ast"))
      throw markFailure(
        Object.assign(
          new Error(
            "REJECTED: structurally rewritable existing files require file_patch with patchStrategy 'ast'",
          ),
          {
            code: "execution_failed",
            details: {
              stage: "write",
              reason: "structural_overwrite",
              patchStrategy: "ast",
            },
            retryable: true,
            suggestedNextCall: "file_patch",
          },
        ),
        "write.guard",
      );
    mode = existing.mode;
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
      content: request.content,
      candidateSha256: sha256(request.content),
      identity: existing ? { dev: existing.dev, ino: existing.ino } : null,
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
      // eslint-disable-next-line no-unsafe-finally -- Preserve preflight and cleanup failures together with affected paths.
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

interface CommittedBatchEntry {
  resolvedPath: string;
  result: Record<string, unknown>;
}

async function optionalContent(
  filePath: string,
  storage?: BatchStorage,
): Promise<PatchSource | undefined> {
  // Creation has no rollback material. Do not provision private storage
  // before discovering absence. Commit rechecks absence before rename.
  const exists = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return exists ? readText(filePath, "file_write", storage) : undefined;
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
): Promise<Prepared[]> {
  const prepared: Prepared[] = [];
  try {
    for (const { request, resolvedPath } of entries)
      prepared.push(await preflight(resolvedPath, request));
    return prepared;
  } catch (error) {
    discardPreparedPreviews(prepared);
    throw error;
  }
}

async function rollbackFileBatch(
  committed: CommittedBatchEntry[],
  storage: BatchStorage,
  fence: () => Promise<void>,
): Promise<void> {
  const failures: unknown[] = [];
  const affectedPaths: string[] = [];
  for (const { resolvedPath, result } of committed.reverse()) {
    const snapshot = storage.originals.get(resolvedPath);
    try {
      await fence();
      if (snapshot) {
        await commit(
          resolvedPath,
          snapshot,
          process.platform === "win32" ? undefined : snapshot.mode,
          storage.candidates.get(resolvedPath)?.sourceBlob ??
            String(result.sha256),
          {
            chmod: snapshot.mode & 0o777,
            ...(process.platform === "win32"
              ? {}
              : { chown: { gid: snapshot.gid, uid: snapshot.uid } }),
          },
          fence,
        );
        continue;
      }
      verifyExpectedHash(
        String(result.sha256),
        (await inspectFileSnapshot(resolvedPath)).sha256,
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
    storage: BatchStorage,
  ) => Promise<Prepared>,
  mutates: (request: T) => boolean,
  fence: () => Promise<void>,
  signal: AbortSignal | undefined,
  receiptState: ReceiptBatchState,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  await using durableSnapshots = new FileSnapshotCollection();
  await using candidates = new FileSnapshotCollection<StagedBlob>();
  const storage = { originals: durableSnapshots, candidates };
  const prepared = await prepareFileBatch(entries, (filePath, request) =>
    preflight(filePath, request, fence, storage),
  ).catch((error: unknown) => {
    throw markFailure(
      error,
      tool === "file_patch" ? "patch.preflight" : "write.preflight",
    );
  });
  const files: Record<string, unknown> = {};
  const committed: CommittedBatchEntry[] = [];
  const workspace = currentWorkspace() ?? null;
  const plannedEntries = entries.filter((entry) => mutates(entry.request));
  // Bind the exact submitted diff, not just equivalent candidate bytes. Keep
  // operation data out of the recovery journal and use the reserved payload
  // for receipt-only commits.
  const operationDigests: { filePath: string; sha256: string }[] = [];
  const sourcePlan = plannedEntries.map((entry) => {
    if (workspace && tool === "file_patch") {
      const request = entry.request as PatchBatchRequest;
      const diff = request.previewReceipt
        ? previewReceipts.get(request.previewReceipt)?.normalizedOperations
            .unifiedDiff
        : request.unifiedDiff;
      if (diff)
        operationDigests.push({
          filePath: entry.resolvedPath,
          sha256: sha256(diff),
        });
    }
    const entryIndex = entries.indexOf(entry);
    const snapshot = durableSnapshots.get(entry.resolvedPath);
    return {
      candidateSha256:
        (prepared[entryIndex] as PreparedPatch).candidateSha256 ?? null,
      filePath: entry.resolvedPath,
      sourceContentBase64: null,
      sourceBlob: snapshot?.sourceBlob ?? null,
      sourceGid: process.platform === "win32" ? null : (snapshot?.gid ?? null),
      sourceMode: snapshot?.mode ?? null,
      sourceSha256: snapshot?.sha256 ?? null,
      sourceUid: process.platform === "win32" ? null : (snapshot?.uid ?? null),
    };
  });
  const operationId = workspace
    ? mutationOperationId({
        files: sourcePlan,
        ...(operationDigests.length ? { operationDigests } : {}),
        nonce: randomUUID(),
        storageDomainId: workspace.storageDomain.domainId,
        workspaceId: workspace.workspaceId,
      })
    : randomUUID();
  const finishCommit =
    plannedEntries.length > 0 ? beginPressurePhase(tool, "commit") : undefined;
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
        rollbackFileBatch(committed, storage, fence),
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
    throw markFailure(
      error,
      tool === "file_patch" ? "patch.commit" : "write.commit",
    );
  } finally {
    finishCommit?.(
      receiptState.completed
        ? "committed"
        : receiptState.safeToRelease
          ? "rejected"
          : "unknown",
    );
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
    storage: BatchStorage,
  ) => Promise<Prepared>,
  mutates: (request: T) => boolean,
  requiresSharedCoordination: (request: T) => boolean,
  options: FileLockOptions = {},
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
  const entries = Object.entries(requests);
  if (entries.length !== 1) return undefined;
  const [inputPath, input] = entries[0]!;
  // Freeze the operation before configuration and fence acquisition can yield.
  const request = structuredClone(input);
  const config = await currentConfig();
  if (config.safety.mutationLock !== false) return undefined;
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
                  const prepared = await preflightPatchBatch(
                    filePath,
                    request,
                  ).catch((error: unknown) => {
                    throw markFailure(error, "patch.preflight");
                  });
                  let replacing = false;
                  const result = await withPressurePhase(
                    "file_patch",
                    "commit",
                    async () => {
                      const applied = await applyPreparedPatch(
                        filePath,
                        request,
                        prepared,
                        async () => {
                          signal?.throwIfAborted();
                          await checkoutFence();
                          await fileLease.fence();
                        },
                        () => {
                          replacing = true;
                        },
                      );
                      receiptState.completed = true;
                      return applied;
                    },
                    {
                      result: () => "committed",
                      error: () => (replacing ? "unknown" : "rejected"),
                    },
                  ).catch((error: unknown) => {
                    throw markFailure(error, "patch.commit");
                  });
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
    beforeReplace,
    undefined,
    candidate.identity,
    candidate.candidateSha256,
  );
  return {
    chattr: committed.chattr,
    created: !candidate.existing,
    createdDirectories: committed.createdDirectories,
    ...(committed.directorySyncFailed ? { directorySyncFailed: true } : {}),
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
