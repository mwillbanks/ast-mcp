import { randomUUID } from "node:crypto";
import { createReadStream, type Dirent } from "node:fs";
import {
  chmod,
  chown,
  lstat,
  opendir,
  readdir,
  rm,
  rmdir,
} from "node:fs/promises";
import path from "node:path";

import { currentConfig } from "../config";
import {
  beginMutation,
  completeMutation,
  failMutation,
  mutationOperationId,
  recordMutationCommit,
  recordMutationRollback,
} from "../intelligence/mutation/index.ts";
import { ParserWorkerPool } from "../intelligence/parser/index.ts";
import { currentWorkspace } from "../intelligence/workspace/context.ts";
import { detectAstLanguage } from "../patch/languages";
import { createDeadline } from "./deadline";
import { resultPathFor } from "./display-path";
import { sha256File } from "./hash";
import { withFileLocks } from "./locks";
import { requiresSharedMutationRemoval } from "./mutation-coordination.ts";
import { assertReadableTree } from "./path-policy";
import { pathWithin } from "./path-utils";
import {
  fileOperationRootForPath,
  referenceRootForPath,
  resolveWritablePath,
} from "./paths";
import { requireExpectedHash, verifyExpectedHash } from "./policy";
import {
  createReferenceTargetIndex,
  referencedTargets,
} from "./reference-target-index";
import {
  ignoreFailure,
  stageFileSnapshot,
  restoreSnapshotBlob,
  FileSnapshotCollection,
} from "./snapshot-blob";

export interface FileDeleteRequest {
  expectedSha256?: string;
  forceReferences?: boolean;
}

export type FileDeleteBatch = Record<string, FileDeleteRequest>;

// Reference scans must stay usable on normal repos: 256 MiB total source,
// 120 s overall deadline, up to 2 parser workers (bounded lanes keep parse
// outstanding bytes well under the pool's 16 MiB default; more workers
// oversubscribe small CI runners and starve concurrent ordinary ops).
const REFERENCE_TOTAL_SOURCE_BYTES = 256 * 1024 * 1024;
const REFERENCE_TOTAL_DEADLINE_MS = 120_000;
const REFERENCE_INVENTORY_LIMIT = 100_000;
const REFERENCE_MAX_FILE_BYTES = 2 * 1024 * 1024;
const REFERENCE_PARSE_CONCURRENCY = 2;
// Per-file parse timeout includes queue wait and cold grammar load. A
// pathological candidate (measured 3.2 s parse locally for one 1.6 MiB
// generated file) must fail closed inside this bound instead of holding
// the whole delete open past callers' independent deadlines.
const REFERENCE_PARSE_TIMEOUT_MS = 2_000;

interface ReferenceVerification {
  pool: ParserWorkerPool;
  signal: AbortSignal;
  targets: Set<string>;
  targetIndex: Map<string, string[]>;
  candidates: number;
  sourceBytes: number;
  directories: Map<string, Dirent[]>;
  imports: Map<string, string[]>;
  fingerprints: Map<string, string>;
  roots: Map<string, Map<string, string[]>>;
}

function referenceFailure(
  message: string,
  cause?: unknown,
  details?: Record<string, unknown>,
  retryable = true,
): Error {
  return Object.assign(new Error(message, { cause }), {
    code: "reference_verification_failed",
    retryable,
    suggestedNextCall:
      "Review references before retrying file_delete with forceReferences",
    ...(details ? { details } : {}),
  });
}

// ctimeMs cannot be restored by utimes/preserved copies, unlike mtimeMs.
function fingerprintOf(stats: {
  ctimeMs: number;
  ino: number;
  mtimeMs: number;
  size: number;
}): string {
  return `${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}:${stats.ino}`;
}

function referenceFailureDetails(verification: ReferenceVerification) {
  return {
    candidates: verification.candidates,
    inventoryLimit: REFERENCE_INVENTORY_LIMIT,
    sourceBytes: verification.sourceBytes,
    sourceByteLimit: REFERENCE_TOTAL_SOURCE_BYTES,
  };
}

async function* referenceCandidates(
  root: string,
  verification: ReferenceVerification,
  fresh = false,
) {
  const { signal } = verification;
  const pending = [root];
  // Fresh walks bypass the scan cache and count per root; scan walks cache
  // inventories (including overlapping roots) and count cumulatively.
  let inventoried = 0;
  while (pending.length) {
    signal.throwIfAborted();
    const directory = pending.pop()!;
    let entries = fresh ? undefined : verification.directories.get(directory);
    if (!entries) {
      entries = [];
      for await (const entry of await opendir(directory)) {
        signal.throwIfAborted();
        if (
          (fresh ? ++inventoried : ++verification.candidates) >
          REFERENCE_INVENTORY_LIMIT
        )
          throw referenceFailure(
            "Reference verification exceeds the inventory limit",
            undefined,
            referenceFailureDetails(verification),
            false,
          );
        entries.push(entry);
      }
      if (!fresh) verification.directories.set(directory, entries);
    }
    for (const entry of entries) {
      signal.throwIfAborted();
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const candidate = path.join(entry.parentPath, entry.name);
      if (entry.isDirectory()) pending.push(candidate);
      else if (entry.isFile()) yield candidate;
    }
  }
}

async function candidateImports(
  candidate: string,
  verification: ReferenceVerification,
  signal: AbortSignal,
): Promise<string[]> {
  const cached = verification.imports.get(candidate);
  if (cached) return cached;
  const language = detectAstLanguage(candidate);
  if (!language) return [];
  const metadata = await lstat(candidate);
  verification.fingerprints.set(candidate, fingerprintOf(metadata));
  // A candidate replaced by a directory (or other non-file) is unreadable:
  // fail closed here instead of depending on platform-specific directory
  // size/read semantics (Windows reports a directory's Bun.file size
  // above the byte limit, diverting to the wrong error shape).
  if (!metadata.isFile())
    throw referenceFailure(
      "Reference verification could not read a scanned candidate; no files were deleted",
      undefined,
      referenceFailureDetails(verification),
    );
  const file = Bun.file(candidate);
  if (file.size > REFERENCE_MAX_FILE_BYTES)
    throw referenceFailure(
      "Reference verification source exceeds the byte limit",
      undefined,
      referenceFailureDetails(verification),
      false,
    );
  signal.throwIfAborted();
  const stream = createReadStream(candidate, {
    end: REFERENCE_MAX_FILE_BYTES,
    signal,
  });
  const chunks: Buffer[] = [];
  let bytes: Buffer;
  try {
    for await (const chunk of stream) {
      signal.throwIfAborted();
      chunks.push(Buffer.from(chunk));
    }
    signal.throwIfAborted();
    bytes = Buffer.concat(chunks);
  } finally {
    stream.destroy();
  }
  verification.sourceBytes += bytes.byteLength;
  if (
    bytes.byteLength > REFERENCE_MAX_FILE_BYTES ||
    verification.sourceBytes > REFERENCE_TOTAL_SOURCE_BYTES
  )
    throw referenceFailure(
      "Reference verification exceeds the source byte limit",
      undefined,
      referenceFailureDetails(verification),
      false,
    );
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    // Invalid bytes fail identically on every retry: deterministic.
    throw referenceFailure(
      "Reference verification encountered invalid source",
      error,
      referenceFailureDetails(verification),
      false,
    );
  }
  const facts = await verification.pool.parse(
    {
      languageId: language,
      source,
    },
    { signal, timeoutMs: REFERENCE_PARSE_TIMEOUT_MS },
  );
  if (facts.diagnostics.some((diagnostic) => diagnostic.severity === "error"))
    throw referenceFailure(
      "Reference verification encountered invalid source",
      undefined,
      referenceFailureDetails(verification),
      false,
    );
  const bases = facts.imports
    .filter((entry) => entry.source.startsWith("."))
    .map((entry) => path.resolve(path.dirname(candidate), entry.source));
  verification.imports.set(candidate, bases);
  return bases;
}

async function importersFor(
  filePath: string,
  root: string,
  verification: ReferenceVerification,
): Promise<string[]> {
  const cached = verification.roots.get(root);
  if (cached) return cached.get(filePath) ?? [];
  const importers = new Map<string, string[]>();
  // One lane aborts its siblings so a failure stops the scan promptly.
  const laneAbort = new AbortController();
  const signal = AbortSignal.any([verification.signal, laneAbort.signal]);
  try {
    const eligible: string[] = [];
    for await (const candidate of referenceCandidates(root, verification)) {
      if (verification.targets.has(candidate)) continue;
      const language = detectAstLanguage(candidate);
      if (
        !language ||
        [".json", ".jsonc", ".toml", ".yaml", ".yml"].includes(
          path.extname(candidate).toLowerCase(),
        )
      )
        continue;
      eligible.push(candidate);
    }
    let next = 0;
    const lane = async () => {
      while (true) {
        signal.throwIfAborted();
        const index = next;
        next += 1;
        if (index >= eligible.length) return;
        const candidate = eligible[index]!;
        const bases = await candidateImports(candidate, verification, signal);
        signal.throwIfAborted();
        for (const target of referencedTargets(
          verification.targetIndex,
          bases,
        )) {
          const matches = importers.get(target) ?? [];
          matches.push(path.relative(root, candidate));
          importers.set(target, matches);
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(REFERENCE_PARSE_CONCURRENCY, eligible.length) },
        async () => {
          try {
            await lane();
          } catch (error) {
            laneAbort.abort(error);
            throw error;
          }
        },
      ),
    );
  } catch (error) {
    // Deterministic failures (byte caps, invalid source) keep their
    // non-retryable marker instead of being re-wrapped as transient.
    if ((error as { code?: string }).code === "reference_verification_failed")
      throw error;
    throw referenceFailure(
      "Reference verification could not complete within parser, input, or inventory limits; no files were deleted",
      error,
      referenceFailureDetails(verification),
    );
  }
  for (const matches of importers.values()) matches.sort();
  verification.roots.set(root, importers);
  return importers.get(filePath) ?? [];
}

async function parseRecheckCandidates(
  candidates: string[],
  verification: ReferenceVerification,
  fresh: Set<string>,
): Promise<void> {
  const laneAbort = new AbortController();
  const signal = AbortSignal.any([verification.signal, laneAbort.signal]);
  let next = 0;
  const lane = async () => {
    while (true) {
      signal.throwIfAborted();
      const index = next;
      next += 1;
      if (index >= candidates.length) return;
      const candidate = candidates[index]!;
      verification.imports.delete(candidate);
      let bases: string[];
      try {
        bases = await candidateImports(candidate, verification, signal);
      } catch (error) {
        if (
          (error as { code?: string }).code === "reference_verification_failed"
        )
          throw error;
        throw referenceFailure(
          "Reference recheck could not complete; no files were deleted",
          error,
          referenceFailureDetails(verification),
        );
      }
      if (referencedTargets(verification.targetIndex, bases).size > 0)
        throw referenceFailure(
          fresh.has(candidate)
            ? `Reference verification found a reference from new file ${path.basename(candidate)} after the initial scan; no files were deleted`
            : `Reference verification found a new reference from ${path.basename(candidate)} after the initial scan; no files were deleted`,
          undefined,
          referenceFailureDetails(verification),
          false,
        );
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(REFERENCE_PARSE_CONCURRENCY, candidates.length) },
      async () => {
        try {
          await lane();
        } catch (error) {
          laneAbort.abort(error);
          throw error;
        }
      },
    ),
  );
}

/**
 * Re-stat every candidate scanned during verification, reparse those whose
 * fingerprint changed, and parse candidates that did not exist at scan time.
 * Called with mutation locks held so a file saved or created after the scan
 * cannot silently gain a reference to a target.
 */
export async function recheckChangedReferenceCandidates(
  verification: ReferenceVerification,
): Promise<void> {
  // One observation: candidates whose fingerprint changed since they were
  // last parsed, plus walk-discovered candidates never parsed. Fresh walks
  // bypass the scan cache so files created after the scan are seen.
  const collectCandidates = async () => {
    const changed: string[] = [];
    for (const [candidate, scannedFingerprint] of verification.fingerprints) {
      let currentFingerprint: string;
      try {
        currentFingerprint = fingerprintOf(await lstat(candidate));
      } catch (error) {
        // A vanished candidate can no longer reference a target.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw referenceFailure(
          "Reference recheck could not stat a scanned candidate; no files were deleted",
          error,
          referenceFailureDetails(verification),
        );
      }
      if (currentFingerprint !== scannedFingerprint) changed.push(candidate);
    }
    const fresh: string[] = [];
    const inventory = new Set<string>();
    for (const root of verification.roots.keys()) {
      try {
        for await (const candidate of referenceCandidates(
          root,
          verification,
          true,
        )) {
          if (verification.targets.has(candidate)) continue;
          const language = detectAstLanguage(candidate);
          if (
            !language ||
            [".json", ".jsonc", ".toml", ".yaml", ".yml"].includes(
              path.extname(candidate).toLowerCase(),
            )
          )
            continue;
          inventory.add(candidate);
          if (
            verification.fingerprints.has(candidate) ||
            verification.imports.has(candidate)
          )
            continue;
          fresh.push(candidate);
        }
      } catch (error) {
        if (
          (error as { code?: string }).code === "reference_verification_failed"
        )
          throw error;
        throw referenceFailure(
          "Reference recheck could not complete; no files were deleted",
          error,
          referenceFailureDetails(verification),
        );
      }
    }
    return { candidates: [...changed, ...fresh], fresh, inventory };
  };
  // Inventory-only relist: the eligible candidate paths on disk right now,
  // independent of what was already parsed.
  const listInventory = async () => {
    const inventory = new Set<string>();
    for (const root of verification.roots.keys()) {
      try {
        for await (const candidate of referenceCandidates(
          root,
          verification,
          true,
        )) {
          if (verification.targets.has(candidate)) continue;
          if (
            !detectAstLanguage(candidate) ||
            [".json", ".jsonc", ".toml", ".yaml", ".yml"].includes(
              path.extname(candidate).toLowerCase(),
            )
          )
            continue;
          inventory.add(candidate);
        }
      } catch (error) {
        if (
          (error as { code?: string }).code === "reference_verification_failed"
        )
          throw error;
        throw referenceFailure(
          "Reference recheck could not complete; no files were deleted",
          error,
          referenceFailureDetails(verification),
        );
      }
    }
    return inventory;
  };
  const sameInventory = (a: Set<string>, b: Set<string>) =>
    a.size === b.size && [...a].every((candidate) => b.has(candidate));
  const pool = new ParserWorkerPool({
    minWorkers: 0,
    maxWorkers: REFERENCE_PARSE_CONCURRENCY,
  });
  const previousPool = verification.pool;
  const previousSourceBytes = verification.sourceBytes;
  verification.pool = pool;
  verification.sourceBytes = 0;
  try {
    // A pass snapshots the candidate inventory, parses new/changed
    // candidates, then relists the inventory. Only an empty pass whose
    // relist matches its snapshot may proceed: a file created during
    // either walk or during parsing changes the set and forces another
    // pass, so an empty first pass still gets a confirmatory relist.
    // Still churning after the pass cap fails closed.
    for (let pass = 0; pass < 3; pass += 1) {
      const { candidates, fresh, inventory } = await collectCandidates();
      if (candidates.length)
        await parseRecheckCandidates(candidates, verification, new Set(fresh));
      // Residual: a writer outside our lease (external editors) can still
      // create a file after this relist but before rm; window is one walk.
      if (!candidates.length && sameInventory(inventory, await listInventory()))
        return;
    }
    const { candidates, inventory } = await collectCandidates();
    if (!candidates.length && sameInventory(inventory, await listInventory()))
      return;
    throw referenceFailure(
      "Reference recheck did not stabilize; no files were deleted",
      undefined,
      referenceFailureDetails(verification),
    );
  } finally {
    verification.pool = previousPool;
    verification.sourceBytes = previousSourceBytes;
    await pool.close({ drain: false });
  }
}

function ancestorPaths(filePath: string, root: string): string[] {
  const ancestors: string[] = [];
  let directory = path.dirname(filePath);
  while (true) {
    if (directory === root || !pathWithin(root, directory)) break;
    ancestors.push(directory);
    directory = path.dirname(directory);
  }
  return ancestors;
}

async function authorizedAncestors(filePath: string, root: string) {
  return new Set(
    await Promise.all(
      ancestorPaths(filePath, root).map((directory) =>
        resolveWritablePath(directory, "delete"),
      ),
    ),
  );
}

async function emptyParents(
  filePath: string,
  root: string,
  authorized: Set<string>,
  fence: () => Promise<void>,
) {
  const removedDirectories: string[] = [];
  for (const directory of ancestorPaths(filePath, root)) {
    if (!authorized.has(directory))
      throw new Error(`Directory deletion was not preflighted: ${directory}`);
    let contents: string[] | undefined;
    try {
      contents = await readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (contents?.length !== 0) break;
    await fence();
    try {
      await rmdir(directory);
      removedDirectories.push(directory);
    } catch (error) {
      if (
        ["ENOENT", "ENOTEMPTY", "EEXIST"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        break;
      throw error;
    }
  }
  return removedDirectories;
}

function requireVerifiableReferences(
  referenceRoot: string | undefined,
  capable: boolean,
  inputPath: string,
  forceReferences: boolean | undefined,
): void {
  if (referenceRoot || !capable || forceReferences) return;
  throw Object.assign(
    new Error(
      `file_delete rejected ${inputPath}: references cannot be verified outside configured file-operation roots; set forceReferences to override`,
    ),
    { code: "reference_verification_failed", retryable: false },
  );
}

async function authorizedImporters(
  filePath: string,
  referenceRoot: string | undefined,
  capable: boolean,
  verification: ReferenceVerification,
) {
  if (!referenceRoot || !capable) return [];
  const config = await currentConfig();
  assertReadableTree(config, referenceRoot);
  if (!config.files.read.modes.includes("ast"))
    throw referenceFailure(
      "Reference verification requires AST read access; no files were deleted",
      undefined,
      undefined,
      false,
    );
  return importersFor(filePath, referenceRoot, verification);
}

function requireUnreferenced(
  importers: string[],
  inputPath: string,
  forceReferences: boolean | undefined,
): void {
  if (importers.length === 0 || forceReferences) return;
  throw Object.assign(
    new Error(
      `file_delete rejected ${inputPath}: referenced by ${importers.slice(0, 20).join(", ").slice(0, 4096)}${importers.length > 20 ? ` (showing 20 of ${importers.length})` : ""}; set forceReferences to override`,
    ),
    { code: "reference_verification_failed", retryable: false },
  );
}

async function referenceStatus(
  filePath: string,
  inputPath: string,
  request: FileDeleteRequest,
  verification: ReferenceVerification,
) {
  const referenceRoot = await referenceRootForPath(filePath);
  // An explicit override bypasses advisory parsing, never existing authorization.
  if (request.forceReferences) {
    if (referenceRoot) assertReadableTree(await currentConfig(), referenceRoot);
    return { importers: [], referencesVerified: false };
  }
  const language = detectAstLanguage(filePath);
  // Reference eligibility depends on file identity, not a valid target AST.
  const capable = language !== undefined;
  requireVerifiableReferences(
    referenceRoot,
    capable,
    inputPath,
    request.forceReferences,
  );
  const importers = await authorizedImporters(
    filePath,
    referenceRoot,
    capable,
    verification,
  );
  requireUnreferenced(importers, inputPath, request.forceReferences);
  return { importers, referencesVerified: referenceRoot !== undefined };
}

async function prepareDeleteEntry(
  inputPath: string,
  request: FileDeleteRequest,
  verification: ReferenceVerification,
) {
  const filePath = await resolveWritablePath(inputPath, "delete");
  const metadata = await lstat(filePath);
  if (!metadata.isFile())
    throw new Error(`file_delete accepts files only: ${inputPath}`);
  const root = await fileOperationRootForPath(filePath);
  const removableDirectories = await authorizedAncestors(filePath, root);
  return {
    filePath,
    ...(await referenceStatus(filePath, inputPath, request, verification)),
    removableDirectories,
    request,
    root,
  };
}

export async function deleteFilesSafely(
  requests: FileDeleteBatch,
  signal?: AbortSignal,
) {
  using deadline = createDeadline(REFERENCE_TOTAL_DEADLINE_MS, signal);
  const pool = new ParserWorkerPool({
    minWorkers: 0,
    maxWorkers: REFERENCE_PARSE_CONCURRENCY,
  });
  const verification: ReferenceVerification = {
    directories: new Map(),
    fingerprints: new Map(),
    imports: new Map(),
    roots: new Map(),
    pool,
    targets: new Set<string>(),
    targetIndex: new Map<string, string[]>(),
    candidates: 0,
    sourceBytes: 0,
    signal: deadline.signal,
  };
  const entries: Awaited<ReturnType<typeof prepareDeleteEntry>>[] = [];
  try {
    for (const inputPath of Object.keys(requests)) {
      verification.signal.throwIfAborted();
      const resolved = await resolveWritablePath(inputPath, "delete");
      if (verification.targets.has(resolved))
        throw Object.assign(
          new Error(`file_delete target appears more than once: ${resolved}`),
          { code: "duplicate_target", retryable: false },
        );
      verification.targets.add(resolved);
    }
    verification.targetIndex = createReferenceTargetIndex(verification.targets);
    for (const [inputPath, request] of Object.entries(requests)) {
      verification.signal.throwIfAborted();
      entries.push(await prepareDeleteEntry(inputPath, request, verification));
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if ((error as { code?: string }).code === "reference_verification_failed")
      throw error;
    // Only parser errors and the overall verification deadline need translation.
    if (
      verification.signal.aborted ||
      (error as { name?: string }).name === "ParserError"
    )
      throw referenceFailure(
        "Reference verification could not complete within parser limits; no files were deleted",
        error,
        referenceFailureDetails(verification),
      );
    throw error;
  } finally {
    await pool.close({ drain: false });
  }
  signal?.throwIfAborted();
  const outcome = await withFileLocks(
    entries.map(({ filePath }) => filePath),
    async (leases) => {
      const fence = async () => {
        for (const lease of leases) await lease.fence();
      };
      // Locks are held: reparse only candidates changed since the scan, and
      // only against targets whose references were actually verified.
      const verifiedTargets = entries
        .filter(({ referencesVerified }) => referencesVerified)
        .map(({ filePath }) => filePath);
      if (verifiedTargets.length) {
        const previousTargetIndex = verification.targetIndex;
        verification.targetIndex = createReferenceTargetIndex(verifiedTargets);
        try {
          await recheckChangedReferenceCandidates(verification);
        } finally {
          verification.targetIndex = previousTargetIndex;
        }
      }
      await using snapshots = new FileSnapshotCollection();
      for (const { filePath, request } of entries) {
        await requireExpectedHash(request.expectedSha256, "file_delete");
        const snapshot = await stageFileSnapshot(filePath, signal);
        snapshots.set(filePath, snapshot);
        verifyExpectedHash(request.expectedSha256, snapshot.sha256);
      }
      const workspace = currentWorkspace() ?? null;
      const sourcePlan = entries.map(({ filePath }) => {
        const snapshot = snapshots.get(filePath);
        return {
          candidateSha256: null,
          filePath,
          sourceContentBase64: null,
          sourceBlob: snapshot?.sourceBlob ?? null,
          sourceGid:
            process.platform === "win32" ? null : (snapshot?.gid ?? null),
          sourceMode: snapshot?.mode ?? null,
          sourceSha256: snapshot?.sha256 ?? null,
          sourceUid:
            process.platform === "win32" ? null : (snapshot?.uid ?? null),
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
      const commits: Array<{
        deleted: true;
        filePath: string;
        sha256: string;
      }> = [];
      let began = false;
      try {
        signal?.throwIfAborted();
        snapshots.disposable = false;
        await beginMutation({
          files: sourcePlan,
          operationId,
          tool: "file_delete",
          workspace,
        });
        began = true;
        await snapshots.verify(signal);
        const files: Record<string, unknown> = {};
        for (const {
          filePath,
          importers,
          referencesVerified,
          request,
        } of entries) {
          signal?.throwIfAborted();
          await fence();
          signal?.throwIfAborted();
          verifyExpectedHash(
            snapshots.get(filePath)!.sha256,
            await sha256File(filePath, signal),
          );
          signal?.throwIfAborted();
          await rm(filePath);
          const snapshot = snapshots.get(filePath);
          if (!snapshot) throw new Error("mutation_snapshot_missing");
          const commit = {
            deleted: true as const,
            filePath,
            sha256: snapshot.sha256,
          };
          commits.push(commit);
          await recordMutationCommit(operationId, commit);
          files[resultPathFor(filePath)] = {
            deleted: true,
            forcedReferences:
              importers.length > 0 && request.forceReferences === true,
            referenceVerificationBypassed:
              !referencesVerified && request.forceReferences === true,
          };
        }
        const intelligenceRefresh = await completeMutation(
          operationId,
          commits,
        );
        snapshots.disposable = true;
        return {
          files,
          ...(intelligenceRefresh ? { intelligenceRefresh } : {}),
        };
      } catch (error) {
        if (began) await ignoreFailure(failMutation(operationId, error));
        const rollbackErrors: unknown[] = [];
        const affectedPaths: string[] = [];
        for (const commit of [...commits].reverse()) {
          const snapshot = snapshots.get(commit.filePath);
          if (!snapshot) continue;
          try {
            await fence();
            await restoreSnapshotBlob(snapshot, commit.filePath, fence);
            if (process.platform !== "win32") {
              await fence();
              await chown(commit.filePath, snapshot.uid, snapshot.gid);
            }
            await fence();
            await chmod(commit.filePath, snapshot.mode);
            const [restoredSha256, restoredMetadata] = await Promise.all([
              sha256File(commit.filePath),
              lstat(commit.filePath),
            ]);
            if (
              restoredSha256 !== snapshot.sha256 ||
              (restoredMetadata.mode & 0o7777) !== (snapshot.mode & 0o7777) ||
              (process.platform !== "win32" &&
                (restoredMetadata.uid !== snapshot.uid ||
                  restoredMetadata.gid !== snapshot.gid))
            )
              throw new Error("file_delete_rollback_verification_failed");
          } catch (rollbackError) {
            affectedPaths.push(commit.filePath);
            rollbackErrors.push(
              Object.assign(
                new Error("Delete rollback failed", { cause: rollbackError }),
                {
                  details: { affectedPaths: [commit.filePath] },
                },
              ),
            );
          }
        }
        if (began && rollbackErrors.length === 0) {
          try {
            await recordMutationRollback(operationId);
            snapshots.disposable = true;
          } catch {}
        }
        if (rollbackErrors.length > 0)
          throw Object.assign(
            new AggregateError(
              [error, ...rollbackErrors],
              "file_delete failed and rollback requires recovery",
            ),
            { details: { affectedPaths } },
          );
        throw error;
      }
    },
    { requireSharedCoordination: requiresSharedMutationRemoval, signal },
  );
  const roots = [...new Set(entries.map(({ root }) => root))].sort();
  let cleanup: { status: "deferred" | "failed"; code: string } | undefined;
  const removedDirectories = await withFileLocks(
    roots.map((root) => path.join(root, ".ast-mcp-directory-cleanup")),
    async (leases) => {
      const fence = async () => {
        for (const lease of leases) await lease.fence();
      };
      const removed = new Set<string>();
      for (const { filePath, removableDirectories, root } of entries)
        for (const directory of await emptyParents(
          filePath,
          root,
          removableDirectories,
          fence,
        ))
          removed.add(directory);
      return [...removed].sort();
    },
    // Deletion is already committed. Caller cancellation must not misreport it.
    { deadline: Date.now() + 1_000 },
  ).catch((error: unknown) => {
    const code = (error as { code?: string } | null)?.code;
    cleanup =
      code === "lock_deadline"
        ? { status: "deferred", code }
        : {
            status: "failed",
            code: ["lock_fenced", "EACCES", "EPERM"].includes(code ?? "")
              ? code!
              : "cleanup_failed",
          };
    return undefined;
  });
  return {
    ...outcome,
    removedDirectories: (removedDirectories ?? []).map((directory) =>
      resultPathFor(directory),
    ),
    ...(cleanup ? { cleanup } : {}),
  };
}
