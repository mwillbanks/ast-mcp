import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import { nestedWorktreeFilter } from "../../runtime/git-worktrees.ts";
import { sha256 } from "../../runtime/hash.ts";
import { pathWithin } from "../../runtime/path-utils.ts";
import { terminateProcessTree } from "../../runtime/subprocess.ts";
import { isTransactionLockArtifact } from "../../runtime/transaction-lock.ts";
import {
  createRevisionId,
  dirtyOverlayArtifactIdentity,
  type ResolvedRevision,
  type RevisionSelector,
  RevisionSelectorSchema,
} from "../contracts/index.ts";
import { WorkspaceError } from "./errors.ts";
import { managedStorageFilter } from "./storage.ts";

export interface GitWorkspaceIdentity {
  branch: string | null;
  checkoutRoot: string;
  commonGitDirectory: string | null;
  gitDirectory: string | null;
  headOid: string | null;
  isGit: boolean;
  isLinkedWorktree: boolean;
  repositoryRoot: string;
}

const workspaceGitContext = new AsyncLocalStorage<{
  signal?: AbortSignal;
  timeoutMs?: number;
}>();

export function withWorkspaceGitContext<T>(
  options: { signal?: AbortSignal; timeoutMs?: number },
  operation: () => T,
): T {
  const previous = workspaceGitContext.getStore();
  return workspaceGitContext.run(
    {
      signal: options.signal ?? previous?.signal,
      timeoutMs: options.timeoutMs ?? previous?.timeoutMs,
    },
    operation,
  );
}

interface GitResult {
  code: number;
  stderr: string;
  stdout: Uint8Array;
}

function throwIfGitAborted(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Git operation was aborted");
}

function sanitizedGitEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("GIT_"))
      environment[name] = value;
  }
  environment.GIT_OPTIONAL_LOCKS = "0";
  environment.LC_ALL = "C";
  return environment;
}

async function readBoundedGitOutput(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  terminate: () => void,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      if (next.value.byteLength > maxBytes - size) {
        terminate();
        throw Object.assign(new Error("Git output exceeds the byte limit"), {
          code: "git_output_limit_exceeded",
        });
      }
      chunks.push(next.value);
      size += next.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function runGitRaw(
  directory: string,
  args: string[],
  signal?: AbortSignal,
  assertNotAborted: (signal?: AbortSignal) => void = throwIfGitAborted,
  maxStdoutBytes?: number,
): Promise<GitResult> {
  const context = workspaceGitContext.getStore();
  const deadline = new AbortController();
  const effectiveSignal = signal ?? context?.signal;
  const combined = effectiveSignal
    ? AbortSignal.any([effectiveSignal, deadline.signal])
    : deadline.signal;
  assertNotAborted(combined);
  const timeoutMs = Math.max(0, context?.timeoutMs ?? 30_000);
  if (timeoutMs === 0)
    throw new WorkspaceError(
      "workspace_git_failure",
      "Git operation deadline expired",
      undefined,
      true,
    );
  const child = Bun.spawn(["git", "-C", directory, ...args], {
    detached: process.platform !== "win32",
    env: sanitizedGitEnvironment(),
    stderr: "pipe",
    stdout: "pipe",
  });
  const timer = setTimeout(
    () =>
      deadline.abort(
        new WorkspaceError(
          "workspace_git_failure",
          "Git operation deadline expired",
          { timeoutMs },
          true,
        ),
      ),
    timeoutMs,
  );
  let termination: Promise<void> | undefined;
  const terminate = () => {
    termination ??= terminateProcessTree(child, {
      ensureDescendantsExit: true,
      graceMs: 250,
    });
  };
  effectiveSignal?.addEventListener("abort", terminate, { once: true });
  deadline.signal.addEventListener("abort", terminate, { once: true });
  if (combined.aborted) terminate();
  try {
    const [code, stderr, stdout] = await Promise.all([
      child.exited,
      readBoundedGitOutput(child.stderr, 64 * 1024, terminate),
      readBoundedGitOutput(
        child.stdout,
        maxStdoutBytes ?? 64 * 1024 * 1024,
        terminate,
      ),
    ]);
    assertNotAborted(combined);
    return {
      code,
      stderr: Buffer.from(stderr).toString("utf8").trim(),
      stdout,
    };
  } catch (error) {
    assertNotAborted(combined);
    throw error;
  } finally {
    clearTimeout(timer);
    effectiveSignal?.removeEventListener("abort", terminate);
    deadline.signal.removeEventListener("abort", terminate);
    if (termination) await termination;
  }
}

async function canonical(target: string): Promise<string> {
  return realpath(target).catch(() => path.resolve(target));
}

function repositoryAnchor(
  checkoutRoot: string,
  commonGitDirectory: string,
): string {
  if (
    path.basename(commonGitDirectory) === ".git" &&
    path.dirname(commonGitDirectory) !== checkoutRoot
  ) {
    return path.dirname(commonGitDirectory);
  }
  return checkoutRoot;
}

function isMissingGitRef(result: GitResult): boolean {
  return result.code === 1 && !result.stderr;
}

function readGitHeadValue(result: GitResult, directory: string, field: string) {
  if (isMissingGitRef(result)) return null;
  if (result.code !== 0)
    throw new WorkspaceError(
      "workspace_git_failure",
      result.stderr || `Git failed with exit code ${result.code}`,
      { directory, field, exitCode: result.code },
    );
  return Buffer.from(result.stdout).toString("utf8").trim() || null;
}

function nonGitWorkspace(directory: string): GitWorkspaceIdentity {
  return {
    branch: null,
    checkoutRoot: directory,
    commonGitDirectory: null,
    gitDirectory: null,
    headOid: null,
    isGit: false,
    isLinkedWorktree: false,
    repositoryRoot: directory,
  };
}

export async function discoverGitWorkspace(
  directory: string,
  { readHead = true }: { readHead?: boolean } = {},
): Promise<GitWorkspaceIdentity> {
  const selected = await realpath(directory).catch((error: unknown) => {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    )
      return null;
    throw error;
  });
  if (!selected) return nonGitWorkspace(path.resolve(directory));
  const args = [
    "rev-parse",
    "--is-inside-work-tree",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-dir",
    "--git-common-dir",
  ];
  const probe = await runGitRaw(selected, args);
  const [inside, ...values] = Buffer.from(probe.stdout)
    .toString("utf8")
    .replace(/\r?\n$/u, "")
    .split(/\r?\n/u);
  const noRepository =
    inside === "" &&
    probe.code === 128 &&
    (probe.stderr ===
      "fatal: not a git repository (or any of the parent directories): .git" ||
      /^fatal: not a git repository \(or any parent up to mount point [^\n]*\)\r?\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.$/u.test(
        probe.stderr,
      ));
  const outsideWorkTree =
    inside === "false" &&
    (probe.code === 0 ||
      (probe.code === 128 &&
        probe.stderr === "fatal: this operation must be run in a work tree"));
  if (noRepository || outsideWorkTree) return nonGitWorkspace(selected);

  if (probe.code !== 0)
    throw new WorkspaceError(
      "workspace_git_failure",
      probe.stderr || `Git failed with exit code ${probe.code}`,
      { args, directory: selected, exitCode: probe.code },
    );
  if (
    inside !== "true" ||
    values.length !== 3 ||
    values.some((value) => !value)
  ) {
    throw new WorkspaceError(
      "workspace_git_failure",
      "Git returned incomplete workspace identity",
      { directory: selected, values },
    );
  }
  const [checkoutRoot, gitDirectory, commonGitDirectory] = await Promise.all([
    canonical(values[0]!),
    canonical(values[1]!),
    canonical(values[2]!),
  ]);
  let headOid: string | null = null;
  let branch: string | null = null;
  if (readHead) {
    const [headResult, branchResult] = await Promise.allSettled([
      runGitRaw(checkoutRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]),
      runGitRaw(checkoutRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    ]);
    if (headResult.status === "rejected") throw headResult.reason;
    if (branchResult.status === "rejected") throw branchResult.reason;
    headOid = readGitHeadValue(headResult.value, checkoutRoot, "headOid");
    branch = readGitHeadValue(branchResult.value, checkoutRoot, "branch");
  }
  return {
    branch,
    checkoutRoot,
    commonGitDirectory,
    gitDirectory,
    headOid,
    isGit: true,
    isLinkedWorktree: gitDirectory !== commonGitDirectory,
    repositoryRoot: await canonical(
      repositoryAnchor(checkoutRoot, commonGitDirectory),
    ),
  };
}

async function refForSelector(
  git: GitWorkspaceIdentity,
  selector: RevisionSelector,
): Promise<string | undefined> {
  if (selector.kind === "commit") return selector.oid;
  if (selector.kind !== "branch" && selector.kind !== "tag") return undefined;
  const ref = `refs/${selector.kind === "branch" ? "heads" : "tags"}/${selector.name}`;
  const validations = [
    runGitRaw(git.checkoutRoot, ["check-ref-format", ref]),
    ...(selector.kind === "branch"
      ? [
          runGitRaw(git.checkoutRoot, [
            "check-ref-format",
            "--branch",
            selector.name,
          ]),
        ]
      : []),
  ];
  const validation = (await Promise.all(validations)).find(
    (result) => result.code !== 0,
  );
  if (validation) {
    throw new WorkspaceError(
      "workspace_revision_invalid",
      `Invalid ${selector.kind} name`,
      {
        selector,
        stderr: validation.stderr,
      },
    );
  }
  return ref;
}

function intentToAddPaths(status: Uint8Array): string[] {
  return Buffer.from(status)
    .toString("utf8")
    .split("\0")
    .flatMap((record) => {
      const match = /^1 \.A [^ ]+ [^ ]+ [^ ]+ [^ ]+ [^ ]+ [^ ]+ (.*)$/su.exec(
        record,
      );
      return match?.[1] ? [match[1]] : [];
    });
}

async function intentToAddIdentity(
  checkoutRoot: string,
  repositoryPath: string,
) {
  const absolutePath = path.join(checkoutRoot, repositoryPath);
  const metadata = await lstat(absolutePath).catch(() => undefined);
  if (!metadata)
    return { contentDigest: null, kind: "missing", path: repositoryPath };
  const content = metadata.isSymbolicLink()
    ? await readlink(absolutePath)
    : await Bun.file(absolutePath).bytes();
  return {
    contentDigest: sha256(content),
    kind: metadata.isSymbolicLink() ? "symlink" : "file",
    path: repositoryPath,
  };
}

export async function gitIndexFingerprint(
  git: GitWorkspaceIdentity,
): Promise<string> {
  if (!git.isGit)
    throw new WorkspaceError(
      "workspace_revision_invalid",
      "Index fingerprints require a Git workspace",
    );
  const [listing, status] = await Promise.all([
    runGitRaw(git.checkoutRoot, ["ls-files", "--stage", "-z"]),
    runGitRaw(git.checkoutRoot, [
      "status",
      "--porcelain=v2",
      "-z",
      "--untracked-files=no",
    ]),
  ]);
  const failed = [listing, status].find((result) => result.code !== 0);
  if (failed)
    throw new WorkspaceError(
      "workspace_git_failure",
      failed.stderr || "Unable to fingerprint the Git index",
      { checkoutRoot: git.checkoutRoot },
    );
  const intentToAdd = await Promise.all(
    intentToAddPaths(status.stdout)
      .sort((left, right) => left.localeCompare(right))
      .map((repositoryPath) =>
        intentToAddIdentity(git.checkoutRoot, repositoryPath),
      ),
  );
  return sha256(
    JSON.stringify({
      indexEntries: Buffer.from(listing.stdout).toString("base64"),
      intentToAdd,
      version: 1,
    }),
  );
}

export class UnresolvedGitRevisionError extends WorkspaceError {
  constructor(selector: RevisionSelector) {
    super(
      "workspace_revision_invalid",
      `Unable to resolve ${selector.kind} revision`,
      { selector },
    );
  }
}

export async function resolveRevision(
  git: GitWorkspaceIdentity,
  repositoryId: string,
  input: RevisionSelector = { kind: "working" },
): Promise<ResolvedRevision> {
  const selector = RevisionSelectorSchema.parse(input);
  if (!git.isGit && selector.kind !== "working") {
    throw new WorkspaceError(
      "workspace_revision_invalid",
      "Non-Git workspaces support only the working revision",
      { selector },
    );
  }

  let resolvedCommitOid =
    selector.kind === "index" ? await gitIndexFingerprint(git) : git.headOid;
  const ref = await refForSelector(git, selector);
  if (ref) {
    const commitRef = `${ref}^{commit}`;
    const result = await runGitRaw(git.checkoutRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      commitRef,
    ]);
    // Git reports a resolved tree or blob with this diagnostic even in quiet mode.
    const wrongObjectType = ["blob", "tree"].some(
      (type) =>
        result.stderr ===
        `error: ${commitRef}: expected commit type, but the object dereferences to ${type} type`,
    );
    if (isMissingGitRef(result) || (result.code === 1 && wrongObjectType))
      throw new UnresolvedGitRevisionError(selector);
    if (result.code !== 0)
      throw new WorkspaceError(
        "workspace_git_failure",
        result.stderr || `Git failed with exit code ${result.code}`,
        { selector, exitCode: result.code },
      );
    resolvedCommitOid =
      Buffer.from(result.stdout).toString("utf8").trim() || null;
  }

  return {
    readOnly: selector.kind !== "working",
    resolvedCommitOid,
    revisionId: createRevisionId({
      repositoryId,
      resolvedCommitOid,
      selector,
    }),
    selector,
  };
}

function repositoryRelativePath(
  git: GitWorkspaceIdentity,
  absolutePath: string,
): string {
  const relative = path.relative(git.checkoutRoot, absolutePath);
  if (relative === "" || !pathWithin(git.checkoutRoot, absolutePath)) {
    throw new WorkspaceError(
      "workspace_mismatch",
      "Revision path must identify a file inside the selected checkout",
      { absolutePath, checkoutRoot: git.checkoutRoot },
    );
  }
  return relative.split(path.sep).join("/");
}

export async function readGitRevisionFile(
  git: GitWorkspaceIdentity,
  revision: ResolvedRevision,
  absolutePath: string,
  signal?: AbortSignal,
  maxBytes?: number,
): Promise<Uint8Array> {
  if (!git.isGit || revision.selector.kind === "working") {
    throw new WorkspaceError(
      "workspace_revision_invalid",
      "Git revision reads require a historical or index workspace",
      { selector: revision.selector },
    );
  }
  const relative = repositoryRelativePath(git, absolutePath);
  const object =
    revision.selector.kind === "index"
      ? `:${relative}`
      : `${revision.resolvedCommitOid}:${relative}`;
  const result = await runGitRaw(
    git.checkoutRoot,
    ["show", object],
    signal,
    throwIfGitAborted,
    maxBytes,
  );
  if (result.code !== 0) {
    throw new WorkspaceError(
      "workspace_revision_invalid",
      `File is unavailable in the selected ${revision.selector.kind} revision`,
      { path: relative, selector: revision.selector, stderr: result.stderr },
    );
  }
  return result.stdout;
}

async function directoryStateDigest(
  directory: string,
  statusCode: string,
): Promise<string> {
  const [head, status] = await Promise.all([
    runGitRaw(directory, ["rev-parse", "--verify", "HEAD"]),
    runGitRaw(directory, ["status", "--porcelain=v1", "-z"]),
  ]);
  return sha256(
    Buffer.concat([
      Buffer.from(statusCode),
      Buffer.from(head.stdout),
      Buffer.from(status.stdout),
    ]),
  );
}

interface GitStatusRecord {
  code: string;
  path: string;
  sourcePath?: string;
}

function normalizedStatusPath(value: string): string {
  return value.split(path.sep).join("/").replace(/\/+$/u, "");
}

export function parseGitPorcelainV1Z(
  output: Uint8Array | string,
): GitStatusRecord[] {
  const fields = (
    typeof output === "string" ? output : Buffer.from(output).toString("utf8")
  )
    .split("\0")
    .filter(Boolean);
  const records: GitStatusRecord[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] as string;
    const code = field.slice(0, 2);
    const destination = normalizedStatusPath(field.slice(3));
    if (!destination) continue;
    const renamedOrCopied =
      code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C";
    const source = renamedOrCopied ? fields[++index] : undefined;
    records.push({
      code,
      path: destination,
      sourcePath: source ? normalizedStatusPath(source) : undefined,
    });
  }
  return records;
}

type DirtyEntry = {
  contentDigest: string | null;
  path: string;
  status: "added" | "modified" | "deleted";
};

async function dirtyEntry(
  git: GitWorkspaceIdentity,
  filePath: string,
  code: string,
  forcedStatus?: DirtyEntry["status"],
): Promise<DirtyEntry> {
  const absolute = path.join(git.checkoutRoot, filePath);
  const metadata = await lstat(absolute).catch(() => undefined);
  const deleted = forcedStatus === "deleted" || code.includes("D") || !metadata;
  const status =
    forcedStatus ??
    (deleted
      ? "deleted"
      : code === "??" || code.includes("A")
        ? "added"
        : "modified");
  const contentDigest = deleted
    ? null
    : metadata?.isDirectory()
      ? await directoryStateDigest(absolute, code)
      : await (
          metadata?.isSymbolicLink()
            ? readlink(absolute)
            : Bun.file(absolute).bytes()
        ).then(sha256, (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
          throw error;
        });
  return {
    contentDigest,
    path: filePath,
    status: contentDigest === null ? "deleted" : status,
  };
}

export async function gitDirtyOverlayId(
  git: GitWorkspaceIdentity,
  repositoryId: string,
  baseRevisionId: string,
  excludedStorageRoot?: string,
): Promise<string | null> {
  if (!git.isGit) return null;
  const result = await runGitRaw(git.checkoutRoot, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  if (result.code !== 0)
    throw new WorkspaceError(
      "workspace_git_failure",
      result.stderr || "Unable to inspect Git working state",
      { checkoutRoot: git.checkoutRoot },
    );
  const records = parseGitPorcelainV1Z(result.stdout).filter(
    (record) => !isTransactionLockArtifact(record.path),
  );
  const insideManagedStorage = managedStorageFilter(
    git.checkoutRoot,
    excludedStorageRoot,
  );
  const nested = await nestedWorktreeFilter(git.checkoutRoot);
  const included = (filePath: string) =>
    !insideManagedStorage(filePath) && !nested(filePath);
  const entries: DirtyEntry[] = [];
  for (const record of records) {
    if (included(record.path))
      entries.push(await dirtyEntry(git, record.path, record.code));
    if (record.sourcePath && included(record.sourcePath)) {
      const copied = record.code.includes("C");
      entries.push(
        await dirtyEntry(
          git,
          record.sourcePath,
          record.code,
          copied ? "modified" : "deleted",
        ),
      );
    }
  }
  if (entries.length === 0) return null;
  entries.sort((left, right) => left.path.localeCompare(right.path));
  return dirtyOverlayArtifactIdentity({
    baseRevisionId,
    checkoutRoot: git.checkoutRoot,
    entries,
    repositoryId,
  });
}

export async function gitWorkingState(
  git: GitWorkspaceIdentity,
  excludedStorageRoot?: string,
) {
  if (!git.isGit)
    return { deleted: false, dirty: false, staged: false, untracked: false };
  const result = await runGitRaw(git.checkoutRoot, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  if (result.code !== 0) {
    throw new WorkspaceError(
      "workspace_git_failure",
      result.stderr || "Unable to inspect Git working state",
      { checkoutRoot: git.checkoutRoot },
    );
  }
  const isManaged = managedStorageFilter(git.checkoutRoot, excludedStorageRoot);
  const nested = await nestedWorktreeFilter(git.checkoutRoot);
  const included = (filePath: string) =>
    !isManaged(filePath) && !nested(filePath);
  const records = parseGitPorcelainV1Z(result.stdout).filter(
    (record) =>
      !isTransactionLockArtifact(record.path) &&
      (included(record.path) ||
        (record.sourcePath !== undefined && included(record.sourcePath))),
  );
  return {
    deleted: records.some(
      (record) =>
        record.code[0] === "D" ||
        record.code[1] === "D" ||
        record.code.includes("R"),
    ),
    dirty: records.length > 0,
    staged: records.some(
      (record) => record.code[0] !== " " && record.code[0] !== "?",
    ),
    untracked: records.some((record) => record.code === "??"),
  };
}
