import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, chown, lstat, readdir, rm, rmdir } from "node:fs/promises";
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
  classifyReferenceFailure,
  createReferenceIndex,
  REFERENCE_TOTAL_SOURCE_BYTES,
  type ReferenceStage,
  walkReferenceInventory,
} from "./reference-inventory";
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
const REFERENCE_TOTAL_DEADLINE_MS = 120_000;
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
  index: ReturnType<typeof createReferenceIndex>;
  roots: Map<string, Map<string, Importers>>;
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

function referenceFailureDetails(
  verification: ReferenceVerification,
  stage: ReferenceStage,
) {
  return classifyReferenceFailure(
    verification.signal.aborted ? "deadline" : stage,
    verification.candidates,
    verification.sourceBytes,
  );
}

function scanFailure(
  verification: ReferenceVerification,
  stage: ReferenceStage,
  error: unknown,
) {
  if ((error as { code?: string })?.code === "reference_verification_failed")
    return error;
  return referenceFailure(
    "Reference verification could not complete; no files were deleted",
    error,
    referenceFailureDetails(verification, stage),
  );
}

async function* referenceCandidates(
  root: string,
  verification: ReferenceVerification,
  signal: AbortSignal,
) {
  for await (const candidate of walkReferenceInventory(root, signal)) {
    verification.candidates++;
    if (verification.targets.has(candidate)) continue;
    const language = detectAstLanguage(candidate);
    if (
      !language ||
      [".json", ".jsonc", ".toml", ".yaml", ".yml"].includes(
        path.extname(candidate).toLowerCase(),
      )
    )
      continue;
    yield { candidate, language };
  }
}

async function readCandidate(
  candidate: string,
  size: number,
  verification: ReferenceVerification,
  signal: AbortSignal,
  stage: ReferenceStage,
) {
  const overflow = () =>
    referenceFailure(
      "Reference verification exceeds the source byte limit",
      undefined,
      referenceFailureDetails(verification, stage),
      false,
    );
  if (size > REFERENCE_MAX_FILE_BYTES) throw overflow();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const digest = createHash("sha256");
  let bytes = 0;
  let source = "";
  const decode = (chunk?: Uint8Array) => {
    try {
      return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
    } catch (error) {
      throw referenceFailure(
        "Reference verification encountered invalid source",
        error,
        referenceFailureDetails(verification, stage),
        false,
      );
    }
  };
  const stream = createReadStream(candidate, {
    end: REFERENCE_MAX_FILE_BYTES,
    signal,
  });
  try {
    for await (const chunk of stream) {
      signal.throwIfAborted();
      bytes += chunk.byteLength;
      verification.sourceBytes += chunk.byteLength;
      if (
        bytes > REFERENCE_MAX_FILE_BYTES ||
        verification.sourceBytes > REFERENCE_TOTAL_SOURCE_BYTES
      )
        throw overflow();
      digest.update(chunk);
      source += decode(chunk);
    }
    signal.throwIfAborted();
    source += decode();
    return { source, digest: digest.digest("hex") };
  } finally {
    stream.destroy();
  }
}

interface Importers {
  count: number;
  examples: string[];
}

function addImporter(
  importers: Map<string, Importers>,
  target: string,
  name: string,
) {
  const matches = importers.get(target) ?? { count: 0, examples: [] };
  matches.count++;
  matches.examples.push(name);
  matches.examples.sort();
  if (matches.examples.length > 20) matches.examples.pop();
  importers.set(target, matches);
}

async function scanRoot(
  root: string,
  verification: ReferenceVerification,
  epoch: number,
  importers?: Map<string, Importers>,
) {
  const recheck = epoch !== 0;
  const { index } = verification;
  const stop = new AbortController();
  const signal = AbortSignal.any([verification.signal, stop.signal]);
  const active = new Set<Promise<void>>();
  let changed = false;

  async function inspect(
    candidate: string,
    language: NonNullable<ReturnType<typeof detectAstLanguage>>,
  ) {
    let stage: ReferenceStage = recheck ? "recheck" : "input";
    try {
      const cached = index.get(candidate);
      if (cached?.epoch === epoch) {
        // Overlapping roots share parsing, but report paths relative to each root.
        if (importers)
          for (const target of JSON.parse(cached.matches) as string[])
            addImporter(importers, target, path.relative(root, candidate));
        return;
      }
      const metadata = await lstat(candidate);
      signal.throwIfAborted();
      if (!metadata.isFile())
        throw new Error("Reference candidate is no longer a file");
      const fingerprint = fingerprintOf(metadata);
      if (cached?.fingerprint === fingerprint) {
        index.mark(candidate, epoch);
        return;
      }
      changed = true;
      const { source, digest } = await readCandidate(
        candidate,
        metadata.size,
        verification,
        signal,
        stage,
      );
      signal.throwIfAborted();
      if (cached?.digest === digest) {
        index.put(
          candidate,
          fingerprint,
          digest,
          JSON.parse(cached.matches),
          epoch,
        );
        return;
      }
      stage = recheck ? "recheck" : "parse";
      const facts = await verification.pool.parse(
        { languageId: language, source },
        { signal, timeoutMs: REFERENCE_PARSE_TIMEOUT_MS },
      );
      signal.throwIfAborted();
      if (
        facts.partial ||
        facts.diagnostics.some((diagnostic) => diagnostic.severity === "error")
      )
        throw referenceFailure(
          "Reference verification encountered invalid source",
          undefined,
          referenceFailureDetails(verification, stage),
          false,
        );
      const bases = facts.imports
        .filter((entry) => entry.source.startsWith("."))
        .map((entry) => path.resolve(path.dirname(candidate), entry.source));
      const targets = [...referencedTargets(verification.targetIndex, bases)];
      if (recheck && targets.length)
        throw referenceFailure(
          `Reference verification found a new reference from ${path.basename(candidate)} after the initial scan; no files were deleted`,
          undefined,
          referenceFailureDetails(verification, "recheck"),
          false,
        );
      index.put(candidate, fingerprint, digest, targets, epoch);
      if (importers)
        for (const target of targets)
          addImporter(importers, target, path.relative(root, candidate));
    } catch (error) {
      stop.abort(scanFailure(verification, stage, error));
    }
  }

  try {
    for await (const { candidate, language } of referenceCandidates(
      root,
      verification,
      signal,
    )) {
      signal.throwIfAborted();
      const pending = inspect(candidate, language).finally(() =>
        active.delete(pending),
      );
      active.add(pending);
      if (active.size === REFERENCE_PARSE_CONCURRENCY)
        await Promise.race(active);
      signal.throwIfAborted();
    }
    await Promise.all(active);
    signal.throwIfAborted();
    return changed;
  } catch (error) {
    stop.abort(error);
    throw scanFailure(
      verification,
      recheck ? "recheck" : "inventory",
      stop.signal.reason,
    );
  } finally {
    // Never close the pager or worker pool while a sibling is still unwinding.
    await Promise.allSettled(active);
  }
}

async function importersFor(
  filePath: string,
  root: string,
  verification: ReferenceVerification,
) {
  let importers = verification.roots.get(root);
  if (!importers) {
    importers = new Map();
    await scanRoot(root, verification, 0, importers);
    verification.roots.set(root, importers);
  }
  return importers.get(filePath);
}

/** Under the mutation lease, require two consecutive stable fresh walks. */
export async function recheckChangedReferenceCandidates(
  verification: ReferenceVerification,
): Promise<void> {
  if (!verification.roots.size) return;
  const pool = new ParserWorkerPool({
    minWorkers: 0,
    maxWorkers: REFERENCE_PARSE_CONCURRENCY,
  });
  const previousPool = verification.pool;
  verification.pool = pool;
  try {
    let stable = false;
    // Three passes may discover changes. Allow a final pass and its confirmation.
    for (let epoch = 1; epoch <= 5; epoch++) {
      let changed = false;
      for (const root of verification.roots.keys()) {
        if (await scanRoot(root, verification, epoch)) changed = true;
      }
      for (const { candidate } of verification.index.missing(epoch)) {
        verification.signal.throwIfAborted();
        // A vanished file cannot import anything. A replacement directory,
        // symlink, unreadable path or omitted file is not proof of absence.
        try {
          await lstat(candidate);
          throw new Error("Scanned candidate disappeared from the inventory");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        changed = true;
      }
      verification.index.discardMissing(epoch);
      verification.signal.throwIfAborted();
      if (!changed && stable) return;
      stable = !changed;
    }
    throw referenceFailure(
      "Reference recheck did not stabilize; no files were deleted",
      undefined,
      referenceFailureDetails(verification, "recheck"),
    );
  } catch (error) {
    throw scanFailure(verification, "recheck", error);
  } finally {
    verification.pool = previousPool;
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

async function referenceStatus(
  filePath: string,
  inputPath: string,
  request: FileDeleteRequest,
  verification: ReferenceVerification,
): Promise<"verified" | "bypassed" | "inapplicable"> {
  const referenceRoot = await referenceRootForPath(filePath);
  const capable = detectAstLanguage(filePath) !== undefined;
  // An explicit override bypasses advisory parsing, never existing authorization.
  if (request.forceReferences) {
    if (referenceRoot) assertReadableTree(await currentConfig(), referenceRoot);
    return capable ? "bypassed" : "inapplicable";
  }
  if (!capable) return "inapplicable";
  if (!referenceRoot)
    throw Object.assign(
      new Error(
        `file_delete rejected ${inputPath}: references cannot be verified outside configured file-operation roots; set forceReferences to override`,
      ),
      { code: "reference_verification_failed", retryable: false },
    );
  const config = await currentConfig();
  assertReadableTree(config, referenceRoot);
  if (!config.files.read.modes.includes("ast"))
    throw referenceFailure(
      "Reference verification requires AST read access; no files were deleted",
      undefined,
      undefined,
      false,
    );
  const importers = await importersFor(filePath, referenceRoot, verification);
  if (importers)
    throw Object.assign(
      new Error(
        `file_delete rejected ${inputPath}: referenced by ${importers.examples.join(", ").slice(0, 4096)}${importers.count > 20 ? ` (showing 20 of ${importers.count})` : ""}; set forceReferences to override`,
      ),
      { code: "reference_verification_failed", retryable: false },
    );
  return "verified";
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
    references: await referenceStatus(
      filePath,
      inputPath,
      request,
      verification,
    ),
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
  using index = createReferenceIndex();
  const pool = new ParserWorkerPool({
    minWorkers: 0,
    maxWorkers: REFERENCE_PARSE_CONCURRENCY,
  });
  const verification: ReferenceVerification = {
    index,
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
        referenceFailureDetails(verification, "parse"),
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
        .filter(({ references }) => references === "verified")
        .map(({ filePath }) => filePath);
      if (verifiedTargets.length) {
        const previousTargetIndex = verification.targetIndex;
        verification.targetIndex = createReferenceTargetIndex(verifiedTargets);
        try {
          await recheckChangedReferenceCandidates(verification);
        } catch (error) {
          signal?.throwIfAborted();
          throw error;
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
        for (const { filePath, references } of entries) {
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
            forcedReferences: false,
            referenceVerificationBypassed: references === "bypassed",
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
