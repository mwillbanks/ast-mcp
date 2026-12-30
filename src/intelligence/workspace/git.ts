import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import { collectBytes, pumpBytes } from "../../runtime/bounded-bytes.ts";
import { nestedWorktreeFilter } from "../../runtime/git-worktrees.ts";
import { sha256, sha256Handle } from "../../runtime/hash.ts";
import { pathWithin } from "../../runtime/path-utils.ts";
import {
  terminateProcessTree,
  waitForChildExit,
  waitForSubprocessIO,
} from "../../runtime/subprocess.ts";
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
      signal:
        options.signal && previous?.signal && options.signal !== previous.signal
          ? AbortSignal.any([options.signal, previous.signal])
          : (options.signal ?? previous?.signal),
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

type GitSink = (bytes: Uint8Array, signal: AbortSignal) => Promise<void>;

async function readBoundedGitOutput(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  signal: AbortSignal,
  abortProducer: () => void,
  consume?: GitSink,
): Promise<Uint8Array> {
  const options = {
    limit,
    signal,
    abortProducer,
    overflow: () =>
      Object.assign(new Error("Git output exceeds the byte limit"), {
        code: "git_output_limit_exceeded",
      }),
  };
  if (!consume) return collectBytes(stream, options);
  await pumpBytes(stream, options, (bytes) =>
    waitForSubprocessIO(consume(bytes, signal), signal),
  );
  return new Uint8Array();
}

export async function runGitRaw(
  directory: string,
  args: string[],
  signal?: AbortSignal,
  assertNotAborted: (signal?: AbortSignal) => void = throwIfGitAborted,
  maxStdoutBytes?: number,
  consume?: GitSink,
): Promise<GitResult> {
  const context = workspaceGitContext.getStore();
  const deadline = new AbortController();
  const signals = new Set(
    [signal, context?.signal].filter((s): s is AbortSignal => !!s),
  );
  const combined = AbortSignal.any([...signals, deadline.signal]);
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
  // A custom policy may request the exit status after cancellation. The
  // operation deadline still bounds both pipe drainage and child exit.
  const cancelled = new AbortController();
  const ioSignal = AbortSignal.any([cancelled.signal, deadline.signal]);
  const cancel = () => {
    terminate();
    try {
      assertNotAborted(combined);
    } catch (error) {
      cancelled.abort(error);
    }
  };
  for (const source of signals)
    source.addEventListener("abort", cancel, { once: true });
  deadline.signal.addEventListener("abort", terminate, { once: true });
  if (combined.aborted) cancel();
  try {
    const [code, stderr, stdout] = await Promise.all([
      waitForChildExit(child, ioSignal),
      readBoundedGitOutput(child.stderr, 64 * 1024, ioSignal, terminate),
      readBoundedGitOutput(
        child.stdout,
        maxStdoutBytes ?? 64 * 1024 * 1024,
        ioSignal,
        terminate,
        consume,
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
    deadline.abort(error);
    throw error;
  } finally {
    clearTimeout(timer);
    for (const source of signals) source.removeEventListener("abort", cancel);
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

/** Decode each NUL field once, even across split multi-byte characters. */
export function gitFieldSink(
  accept: (field: string, signal: AbortSignal) => Promise<void>,
) {
  const decoder = new TextDecoder("utf8", { ignoreBOM: true });
  let fragment = "";
  return {
    async consume(bytes: Uint8Array, signal: AbortSignal) {
      const text = decoder.decode(bytes, { stream: true });
      let offset = 0;
      for (;;) {
        const end = text.indexOf("\0", offset);
        if (end < 0) break;
        const field = fragment + text.slice(offset, end);
        fragment = "";
        if (field) {
          signal.throwIfAborted();
          await accept(field, signal);
        }
        offset = end + 1;
      }
      fragment += text.slice(offset);
    },
    finish() {
      if (fragment || decoder.decode())
        throw new WorkspaceError(
          "workspace_git_failure",
          "Incomplete Git record",
        );
    },
  };
}

async function hashRegularFile(file: string, signal?: AbortSignal) {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    return await sha256Handle(handle, signal);
  } finally {
    await handle.close();
  }
}

async function intentToAddIdentity(
  checkoutRoot: string,
  repositoryPath: string,
  signal: AbortSignal,
) {
  const absolutePath = path.join(checkoutRoot, repositoryPath);
  const metadata = await lstat(absolutePath).catch(() => undefined);
  if (!metadata)
    return { contentDigest: null, kind: "missing", path: repositoryPath };
  return {
    contentDigest: metadata.isSymbolicLink()
      ? sha256(await readlink(absolutePath))
      : await hashRegularFile(absolutePath, signal),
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
  const hash = createHash("sha256").update('{"indexEntries":"');
  let remainder = Buffer.alloc(0);
  const listing = await runGitRaw(
    git.checkoutRoot,
    ["ls-files", "--stage", "-z"],
    undefined,
    undefined,
    undefined,
    async (bytes) => {
      const chunk = remainder.length
        ? Buffer.concat([remainder, bytes])
        : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const end = chunk.length - (chunk.length % 3);
      hash.update(chunk.toString("base64", 0, end));
      remainder = Buffer.from(chunk.subarray(end));
    },
  );
  hash.update(remainder.toString("base64")).update('","intentToAdd":[');
  const intentToAdd: Awaited<ReturnType<typeof intentToAddIdentity>>[] = [];
  let renameSource = false;
  const sink = gitFieldSink(async (record, signal) => {
    if (renameSource) {
      renameSource = false;
      return;
    }
    renameSource = record.startsWith("2 ");
    const match = /^1 \.A [^ ]+ [^ ]+ [^ ]+ [^ ]+ [^ ]+ [^ ]+ (.*)$/su.exec(
      record,
    );
    if (match?.[1])
      intentToAdd.push(
        await intentToAddIdentity(git.checkoutRoot, match[1], signal),
      );
  });
  const status =
    listing.code === 0
      ? await runGitRaw(
          git.checkoutRoot,
          ["status", "--porcelain=v2", "-z", "--untracked-files=no"],
          undefined,
          undefined,
          undefined,
          sink.consume,
        )
      : listing;
  if (status.code !== 0)
    throw new WorkspaceError(
      "workspace_git_failure",
      status.stderr || "Unable to fingerprint the Git index",
      { checkoutRoot: git.checkoutRoot },
    );
  sink.finish();
  if (renameSource)
    throw new WorkspaceError("workspace_git_failure", "Incomplete Git rename");
  intentToAdd.sort((left, right) => left.path.localeCompare(right.path));
  for (const [index, identity] of intentToAdd.entries()) {
    if (index) hash.update(",");
    hash.update(JSON.stringify(identity));
  }
  return hash.update('],"version":1}').digest("hex");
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
  consume?: GitSink,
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
    consume,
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
  const hash = createHash("sha256").update(statusCode);
  for (const args of [
    ["rev-parse", "--verify", "HEAD"],
    ["status", "--porcelain=v1", "-z"],
  ]) {
    const result = await runGitRaw(
      directory,
      args,
      undefined,
      undefined,
      undefined,
      async (bytes) => {
        hash.update(bytes);
      },
    );
    if (result.code !== 0)
      throw new WorkspaceError(
        "workspace_git_failure",
        result.stderr || "Unable to inspect Git directory",
      );
  }
  return hash.digest("hex");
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

export function gitStatusSink(
  accept: (record: GitStatusRecord, signal: AbortSignal) => Promise<void>,
) {
  let pending: string | undefined;
  const fields = gitFieldSink(async (field, signal) => {
    if (!pending && /[RC]/u.test(field.slice(0, 2))) {
      pending = field;
      return;
    }
    const [record] = parseGitPorcelainV1Z(
      pending ? pending + "\0" + field : field,
    );
    pending = undefined;
    if (record) await accept(record, signal);
  });
  return {
    consume: fields.consume,
    finish() {
      fields.finish();
      if (pending)
        throw new WorkspaceError(
          "workspace_git_failure",
          "Incomplete Git rename",
        );
    },
  };
}

async function streamWorkingState(
  git: GitWorkspaceIdentity,
  excludedStorageRoot: string | undefined,
  accept: (
    record: GitStatusRecord,
    included: (file: string) => boolean,
    signal: AbortSignal,
  ) => Promise<void>,
) {
  const managed = managedStorageFilter(git.checkoutRoot, excludedStorageRoot);
  const nested = await nestedWorktreeFilter(git.checkoutRoot);
  const included = (file: string) => !managed(file) && !nested(file);
  const sink = gitStatusSink(async (record, signal) => {
    if (
      !isTransactionLockArtifact(record.path) &&
      (included(record.path) ||
        (record.sourcePath && included(record.sourcePath)))
    )
      await accept(record, included, signal);
  });
  const result = await runGitRaw(
    git.checkoutRoot,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    undefined,
    undefined,
    undefined,
    sink.consume,
  );
  if (result.code !== 0)
    throw new WorkspaceError(
      "workspace_git_failure",
      result.stderr || "Unable to inspect Git working state",
      { checkoutRoot: git.checkoutRoot },
    );
  sink.finish();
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
  signal: AbortSignal,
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
      ? await withWorkspaceGitContext({ signal }, () =>
          directoryStateDigest(absolute, code),
        )
      : await (
          metadata?.isSymbolicLink()
            ? readlink(absolute).then(sha256)
            : hashRegularFile(absolute, signal)
        ).catch((error: NodeJS.ErrnoException) => {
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
  const entries: DirtyEntry[] = [];
  await streamWorkingState(
    git,
    excludedStorageRoot,
    async (record, included, signal) => {
      if (included(record.path))
        entries.push(await dirtyEntry(git, record.path, record.code, signal));
      if (record.sourcePath && included(record.sourcePath)) {
        entries.push(
          await dirtyEntry(
            git,
            record.sourcePath,
            record.code,
            signal,
            record.code.includes("C") ? "modified" : "deleted",
          ),
        );
      }
    },
  );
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
  const state = {
    deleted: false,
    dirty: false,
    staged: false,
    untracked: false,
  };
  if (git.isGit)
    await streamWorkingState(git, excludedStorageRoot, async ({ code }) => {
      state.deleted ||= code.includes("D") || code.includes("R");
      state.dirty = true;
      state.staged ||= code[0] !== " " && code[0] !== "?";
      state.untracked ||= code === "??";
    });
  return state;
}
