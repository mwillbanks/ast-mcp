import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fsPromises from "node:fs/promises";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { withConfig } from "../../../src/config/index.ts";
import { createIdentity } from "../../../src/intelligence/contracts/common.ts";
import {
  createRepositoryId,
  createRevisionId,
  createStorageDomainId,
  createWorkspaceId,
} from "../../../src/intelligence/contracts/index.ts";
import { analyzeDocument } from "../../../src/intelligence/documents/index.ts";
import * as deferredRefresh from "../../../src/intelligence/mutation/experimental-deferred-refresh.ts";
import { refreshMutationIntelligence } from "../../../src/intelligence/mutation/freshness.ts";
import {
  activeMutationLifecycle,
  configureMutationLifecycle,
  type MutationBatchPlan,
  type MutationFileCommit,
  type MutationLifecycle,
  type MutationRefreshResult,
  withMutationLifecycle,
} from "../../../src/intelligence/mutation/index.ts";
import { LanceMutationJournal } from "../../../src/intelligence/mutation/journal.ts";
import {
  acquireFileLock as acquireProductionFileLock,
  clearMutationLockQueuesForTests,
  mutationLockPath,
  mutationSharedDatabasePath,
  withFencedFileLock,
  withFencedFileLocks,
} from "../../../src/intelligence/mutation/locks.ts";
import { createRefreshPages } from "../../../src/intelligence/mutation/refresh-pages.ts";
import {
  ensureMutationLockDirectory,
  LanceMutationLifecycle,
  mutationOperationId,
  mutationTransactionLockPath,
  withLanceMutationLifecycle,
} from "../../../src/intelligence/mutation/service.ts";
import type { MutationJournalRecord } from "../../../src/intelligence/mutation/types.ts";
import { parseSource } from "../../../src/intelligence/parser/index.ts";
import { LanceIntelligenceStore } from "../../../src/intelligence/storage/store.ts";
import {
  type WorkspaceHandle,
  WorkspaceRegistry,
  withWorkspaceContext,
} from "../../../src/intelligence/workspace/index.ts";
import { patchFiles } from "../../../src/patch/engine.ts";
import { applyFileChattr } from "../../../src/runtime/attributes.ts";
import { deleteFilesSafely } from "../../../src/runtime/file-delete.ts";
import { renameFilesSafely } from "../../../src/runtime/file-rename.ts";
import { sha256 } from "../../../src/runtime/hash.ts";
import { readSystemAccount } from "../../../src/runtime/private-lock-directory.ts";
import * as transactionLockRuntime from "../../../src/runtime/transaction-lock.ts";
import {
  createMockTime,
  deferred,
  type MockTime,
} from "../../support/mock-time.ts";

let time: MockTime;
beforeEach(() => {
  time = createMockTime();
});

async function afterLockPoll<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  milliseconds: number,
  controller = new AbortController(),
): Promise<T> {
  const entered = deferred<void>();
  const add = controller.signal.addEventListener.bind(controller.signal);
  const observe = spyOn(
    controller.signal,
    "addEventListener",
  ).mockImplementation(
    (...args: Parameters<AbortSignal["addEventListener"]>) => {
      add(...args);
      if (args[0] === "abort") entered.resolve();
    },
  );
  const result = operation(controller.signal).then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error: error as unknown }),
  );
  try {
    const waiting = await Promise.race([
      entered.promise.then(() => true),
      result.then(() => false),
    ]);
    if (waiting) await time.advanceBy(milliseconds);
    const outcome = await result;
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  } finally {
    controller.abort();
    observe.mockRestore();
  }
}

function acquireFileLock(
  file: string,
  options: Parameters<typeof acquireProductionFileLock>[1] = {},
) {
  if (options.signal) return acquireProductionFileLock(file, options);
  const deadline =
    options.deadline instanceof Date
      ? options.deadline.getTime()
      : options.deadline;
  return afterLockPoll(
    (signal) => acquireProductionFileLock(file, { ...options, signal }),
    deadline === undefined ? 250 : Math.max(0, deadline - time.now()),
  );
}

const roots: string[] = [];

async function temporary(prefix = "ast-mcp-mutation-"): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(async () => {
  delete process.env.AST_MCP_ROOTS;
  delete process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS;
  configureMutationLifecycle(null);
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

function fakeWorkspace(root: string, suffix: string): WorkspaceHandle {
  const storagePath = path.join(root, "index");
  const placement = { kind: "explicit" as const, path: storagePath };
  const storageDomainId = createStorageDomainId({
    engine: "lancedb",
    placement,
    pool: "shared",
    storagePath,
  });
  const commonGitDirectory = path.join(root, `.${suffix}.git`);
  const repositoryId = createRepositoryId({
    canonicalGitCommonDirectory: commonGitDirectory,
  });
  const revisionId = createRevisionId({
    repositoryId,
    resolvedCommitOid: "a".repeat(40),
    selector: { kind: "working" },
  });
  const workspaceId = createWorkspaceId({
    canonicalCheckoutRoot: root,
    configurationGeneration: 1,
    dirtyOverlayId: null,
    repositoryId,
    revisionId,
    storageDomainId,
  });
  return {
    canonicalRootAnchor: root,
    checkoutRoot: root,
    configurationGeneration: 1,
    dirtyOverlayId: null,
    git: {
      branch: "main",
      checkoutRoot: root,
      commonGitDirectory,
      gitDirectory: commonGitDirectory,
      headOid: "a".repeat(40),
      isGit: true,
      isLinkedWorktree: false,
      repositoryRoot: root,
    },
    openedAt: "2026-09-10T00:00:00.000Z",
    repositoryId,
    repositoryRoot: root,
    schemaVersion: "ast-mcp.intelligence.v1",
    selectedRevision: {
      readOnly: false,
      resolvedCommitOid: "a".repeat(40),
      revisionId,
      selector: { kind: "working" },
    },
    storageDomain: {
      domainId: storageDomainId,
      engine: "lancedb",
      placement,
      pool: "shared",
      schemaVersion: "ast-mcp.intelligence.v1",
      storagePath,
    },
    workspaceId,
    writeEligibility: { eligible: true },
  };
}

class RecordingLifecycle implements MutationLifecycle {
  events: string[] = [];
  failFailureRecord = false;
  failRefresh = false;
  plans: MutationBatchPlan[] = [];

  async begin(plan: MutationBatchPlan) {
    this.plans.push(plan);
    this.events.push("begin");
  }
  async committed(_operationId: string, file: MutationFileCommit) {
    this.events.push(`commit:${path.basename(file.filePath)}`);
  }
  async complete(): Promise<MutationRefreshResult> {
    this.events.push("complete");
    if (this.failRefresh) throw new Error("refresh failed");
    return {
      dirtyOverlayId: null,
      generationId: null,
      indexedAt: "2026-09-10T00:00:00.000Z",
      parsedFiles: [],
      skippedFiles: [],
    };
  }
  async failed() {
    this.events.push("failed");
    if (this.failFailureRecord) throw new Error("journal failed");
  }
  async rolledBack() {
    this.events.push("rolled-back");
  }
}

async function git(root: string, ...args: string[]): Promise<string> {
  const process = Bun.spawn(["git", "-C", root, ...args], {
    env: { ...globalThis.process.env, GIT_CONFIG_NOSYSTEM: "1" },
    stderr: "pipe",
    stdout: "pipe",
  });
  const stdout = await new Response(process.stdout).text();
  const stderr = await new Response(process.stderr).text();
  if ((await process.exited) !== 0) throw new Error(stderr);
  return stdout.trim();
}

describe("mutation locks", () => {
  test("serializes locks and supports deterministic multi-lock order", async () => {
    const root = await temporary();
    const first = path.join(root, "a.ts");
    const second = path.join(root, "b.ts");
    const events: string[] = [];
    const entered = deferred<void>();
    const release = deferred<void>();
    const one = withFencedFileLock(first, async (lease) => {
      events.push("one");
      await lease.fence();
      entered.resolve();
      await release.promise;
      events.push("one-done");
    });
    await entered.promise;
    const two = withFencedFileLock(first, async () => {
      events.push("two");
    });
    release.resolve();
    await Promise.all([one, two]);
    expect(events).toEqual(["one", "one-done", "two"]);
    expect(
      await withFencedFileLocks([second, first, second], async (leases) => {
        await Promise.all(leases.map((lease) => lease.fence()));
        return leases.map((lease) => lease.lockPath);
      }),
    ).toHaveLength(2);
  });

  test("honors cancellation and deadlines", async () => {
    const root = await temporary();
    const file = path.join(root, "value.ts");
    const held = await acquireFileLock(file);
    const abort = new AbortController();
    abort.abort();
    await expect(
      acquireFileLock(file, { signal: abort.signal }),
    ).rejects.toMatchObject({
      code: "lock_aborted",
    });
    await expect(
      acquireFileLock(file, { deadline: time.now() - 1 }),
    ).rejects.toMatchObject({ code: "lock_deadline" });
    await expect(
      acquireFileLock(file, { deadline: new Date(time.now() - 1) }),
    ).rejects.toMatchObject({ code: "lock_deadline" });
    await held.release();
  });

  test("recovers expired owners and fences their stale leases", async () => {
    const root = await temporary();
    const file = path.join(root, "value.ts");
    let clock = 1_000;
    const first = await acquireFileLock(file, {
      leaseMs: 100,
      now: () => clock,
      ownerId: "first",
    });
    clock = 2_000;
    await expect(
      acquireFileLock(file, { deadline: time.now() + 30 }),
    ).rejects.toMatchObject({ code: "lock_deadline" });
    const abandoned = await readFile(first.lockPath, "utf8");
    await first.release();
    await writeFile(first.lockPath, abandoned);
    const second = await acquireFileLock(file, {
      leaseMs: 100,
      now: () => clock,
      ownerId: "second",
    });
    expect(second.epoch).toBeGreaterThan(first.epoch);
    await expect(first.fence()).rejects.toMatchObject({ code: "lock_fenced" });
    await first.release();
    await second.fence();
    await second.release();
    expect(await Bun.file(await mutationLockPath(file)).exists()).toBeFalse();
  });

  test("keeps identical relative paths in separate worktrees independent", async () => {
    const root = await temporary();
    const first = path.join(root, "worktree-a", "src", "same.ts");
    const second = path.join(root, "worktree-b", "src", "same.ts");
    await Promise.all([
      mkdir(path.dirname(first), { recursive: true }),
      mkdir(path.dirname(second), { recursive: true }),
    ]);
    let active = 0;
    let maximum = 0;
    let firstEntered!: () => void;
    let releaseFirst!: () => void;
    let secondEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    const releaseFirstPromise = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondEnteredPromise = new Promise<void>((resolve) => {
      secondEntered = resolve;
    });
    const firstLock = withFencedFileLock(first, async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      firstEntered();
      await releaseFirstPromise;
      active -= 1;
    });
    await firstEnteredPromise;
    const secondLock = withFencedFileLock(second, async () => {
      active += 1;
      maximum = Math.max(maximum, active);
      secondEntered();
      active -= 1;
    });
    try {
      await secondEnteredPromise;
    } finally {
      releaseFirst();
    }
    await Promise.all([firstLock, secondLock]);
    expect(maximum).toBe(2);
  });
});

describe("guarded patch integration", () => {
  test("journals commits and reports refresh before returning", async () => {
    const root = await temporary();
    await writeFile(path.join(root, "ast-mcp.toml"), "version = 1\n");
    process.env.AST_MCP_ROOTS = root;
    process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS = "1";
    const file = path.join(root, "notes.txt");
    await writeFile(file, "before\n");
    const sourceMode = (await stat(file)).mode;
    const lifecycle = new RecordingLifecycle();
    configureMutationLifecycle(lifecycle);
    const result = await patchFiles({
      [file]: {
        aiderBlocks: [{ replace: "after", search: "before" }],
        expectedSha256: sha256("before\n"),
        patchStrategy: "aider_block",
      },
    });
    expect(await readFile(file, "utf8")).toBe("after\n");
    expect(lifecycle.events).toEqual(["begin", "commit:notes.txt", "complete"]);
    expect(lifecycle.plans[0]?.files[0]).toMatchObject({
      candidateSha256: sha256("after\n"),
      sourceMode,
      sourceSha256: sha256("before\n"),
    });
    expect(result.intelligenceRefresh).toBeDefined();
  });

  test("rolls back file replacements when refresh fails", async () => {
    const root = await temporary();
    await writeFile(path.join(root, "ast-mcp.toml"), "version = 1\n");
    process.env.AST_MCP_ROOTS = root;
    process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS = "1";
    const file = path.join(root, "notes.txt");
    await writeFile(file, "before\n");
    const originalMode = (await stat(file)).mode & 0o777;
    const lifecycle = new RecordingLifecycle();
    lifecycle.failFailureRecord = true;
    lifecycle.failRefresh = true;
    configureMutationLifecycle(lifecycle);
    await expect(
      patchFiles({
        [file]: {
          aiderBlocks: [{ replace: "after", search: "before" }],
          expectedSha256: sha256("before\n"),
          patchStrategy: "aider_block",
        },
      }),
    ).rejects.toThrow("refresh failed");
    expect(await readFile(file, "utf8")).toBe("before\n");
    expect((await stat(file)).mode & 0o777).toBe(originalMode);
    expect(lifecycle.events).toEqual([
      "begin",
      "commit:notes.txt",
      "complete",
      "failed",
      "rolled-back",
    ]);
  }, 120_000);

  test("binds preview receipts to workspace and revision identity", async () => {
    const temporaryRoot = await temporary();
    const root = await realpath(temporaryRoot);
    process.env.AST_MCP_ROOTS = root;
    process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS = "1";
    const file = path.join(root, "notes.txt");
    await writeFile(file, "before\n");
    const first = fakeWorkspace(root, "a");
    const second = fakeWorkspace(root, "b");
    const config = {
      cwd: root,
      env: {
        AST_MCP_ALLOW_EXTERNAL_ROOTS: "1",
        AST_MCP_ROOTS: root,
      },
    };
    const preview = await withConfig(config, () =>
      withWorkspaceContext(first, () =>
        patchFiles({
          [file]: {
            aiderBlocks: [{ replace: "after", search: "before" }],
            expectedSha256: sha256("before\n"),
            patchStrategy: "aider_block",
            preview: true,
          },
        }),
      ),
    );
    const receipt = (preview.files as Record<string, Record<string, unknown>>)[
      "notes.txt"
    ]?.previewReceipt as string;
    try {
      await expect(
        withConfig(config, () =>
          withWorkspaceContext(second, () =>
            patchFiles({
              [file]: {
                expectedSha256: sha256("before\n"),
                previewReceipt: receipt,
              },
            }),
          ),
        ),
      ).rejects.toThrow("different workspace or revision");
      expect(await readFile(file, "utf8")).toBe("before\n");
    } finally {
      const expiresAt = Date.parse(
        (preview.files as Record<string, Record<string, unknown>>)["notes.txt"]!
          .receiptExpiresAt as string,
      );
      await time.advanceBy(Math.max(0, expiresAt - time.now()));
    }
  });
});

describe("destructive mutation lifecycle", () => {
  test("rolls back deletes when freshness publication fails", async () => {
    const root = await realpath(await temporary());
    process.env.AST_MCP_ROOTS = root;
    process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS = "1";
    const file = path.join(root, "nested", "value.txt");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "value\n");
    await chmod(file, 0o640);
    const originalMetadata = await stat(file);
    const workspace = fakeWorkspace(root, "delete");
    const lifecycle = new RecordingLifecycle();
    lifecycle.failRefresh = true;
    configureMutationLifecycle(lifecycle);
    await expect(
      withConfig(
        {
          cwd: root,
          env: {
            AST_MCP_ALLOW_EXTERNAL_ROOTS: "1",
            AST_MCP_ROOTS: root,
          },
        },
        () =>
          withWorkspaceContext(workspace, () =>
            deleteFilesSafely({
              [file]: { expectedSha256: sha256("value\n") },
            }),
          ),
      ),
    ).rejects.toThrow("refresh failed");
    expect(await readFile(file, "utf8")).toBe("value\n");
    const restoredMetadata = await stat(file);
    if (process.platform !== "win32")
      expect(restoredMetadata.mode & 0o777).toBe(0o640);
    if (process.platform !== "win32") {
      expect(restoredMetadata.uid).toBe(originalMetadata.uid);
      expect(restoredMetadata.gid).toBe(originalMetadata.gid);
    }
    expect(lifecycle.events).toContain("rolled-back");
  });

  test("retains durable recovery when delete ownership rollback fails", async () => {
    if (process.platform === "win32") return;
    const root = await realpath(await temporary());
    process.env.AST_MCP_ROOTS = root;
    process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS = "1";
    const file = path.join(root, "ownership.txt");
    await writeFile(file, "value\n");
    await chmod(file, 0o640);
    const workspace = fakeWorkspace(root, "delete-owner-failure");
    const store = await LanceIntelligenceStore.open(workspace.storageDomain);
    const lifecycle = new LanceMutationLifecycle(store, workspace, async () => {
      throw new Error("refresh failed");
    });
    configureMutationLifecycle(lifecycle);
    const chown = spyOn(fsPromises, "chown").mockRejectedValueOnce(
      new Error("ownership restore denied"),
    );
    try {
      await expect(
        withConfig(
          {
            cwd: root,
            env: {
              AST_MCP_ALLOW_EXTERNAL_ROOTS: "1",
              AST_MCP_ROOTS: root,
            },
          },
          () =>
            withWorkspaceContext(workspace, () =>
              deleteFilesSafely({
                [file]: { expectedSha256: sha256("value\n") },
              }),
            ),
        ),
      ).rejects.toThrow("rollback requires recovery");
      expect(await readFile(file, "utf8")).toBe("value\n");
      const unfinished = await lifecycle.journal.unfinished(
        workspace.workspaceId,
      );
      expect(unfinished).toHaveLength(1);
      expect(unfinished[0]?.tool).toBe("file_delete");
      expect(unfinished[0]?.state).toBe("recovery-required");
      if (unfinished[0])
        await lifecycle.journal.transition(
          unfinished[0].operationId,
          "rolled-back",
        );
    } finally {
      chown.mockRestore();
      await store.shutdownCoordinator();
    }
  });

  test("rolls back renames when freshness publication fails", async () => {
    const root = await realpath(await temporary());
    process.env.AST_MCP_ROOTS = root;
    process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS = "1";
    const source = path.join(root, "source.txt");
    const destination = path.join(root, "destination.txt");
    await writeFile(source, "value\n");
    const workspace = fakeWorkspace(root, "rename");
    const lifecycle = new RecordingLifecycle();
    lifecycle.failRefresh = true;
    configureMutationLifecycle(lifecycle);
    await expect(
      withConfig(
        {
          cwd: root,
          env: {
            AST_MCP_ALLOW_EXTERNAL_ROOTS: "1",
            AST_MCP_ROOTS: root,
          },
        },
        () =>
          withWorkspaceContext(workspace, () =>
            renameFilesSafely({
              [source]: {
                destination,
                expectedSha256: sha256("value\n"),
              },
            }),
          ),
      ),
    ).rejects.toThrow("refresh failed");
    expect(await readFile(source, "utf8")).toBe("value\n");
    expect(await Bun.file(destination).exists()).toBeFalse();
    expect(lifecycle.events).toContain("rolled-back");
  });
});

describe("LanceDB mutation journal and freshness", () => {
  test("persists journal transitions and recovers unfinished records", async () => {
    const root = await temporary();
    await mkdir(path.join(root, ".git"));
    const workspace = fakeWorkspace(root, "c");
    const store = await LanceIntelligenceStore.open(workspace.storageDomain);
    const operationId = mutationOperationId({
      files: [],
      nonce: "one",
      storageDomainId: workspace.storageDomain.domainId,
      workspaceId: workspace.workspaceId,
    });
    const journal = new LanceMutationJournal(
      store,
      () => new Date("2026-09-10T00:00:00.000Z"),
    );
    const firstFile = path.join(root, "first.ts");
    const secondFile = path.join(root, "second.ts");
    await journal.begin({
      files: [
        {
          candidateSha256: "b".repeat(64),
          filePath: firstFile,
          sourceSha256: "a".repeat(64),
        },
        {
          candidateSha256: "d".repeat(64),
          filePath: secondFile,
          sourceSha256: "c".repeat(64),
        },
      ],
      operationId,
      tool: "file_patch",
      workspace,
    });
    await journal.committed(operationId, {
      filePath: firstFile,
      sha256: "e".repeat(64),
    });
    expect((await journal.get(operationId))?.files).toMatchObject([
      { committedSha256: "e".repeat(64) },
      { committedSha256: null },
    ]);
    await journal.transition(operationId, "failed", "rollback_failed");
    expect(await journal.unfinished(workspace.workspaceId)).toHaveLength(1);
    expect(
      await journal.recover(workspace.workspaceId, async () => {}),
    ).toEqual([operationId]);
    const recovered = await journal.get(operationId);
    expect(recovered?.state).toBe("recovered");
    await store.putRows(
      "jobs",
      [
        {
          attempt: recovered?.attempt ?? 0,
          created_at: recovered?.createdAt ?? "",
          error_code: null,
          idempotency_key: operationId,
          job_id: operationId,
          payload_json: JSON.stringify({ ...recovered, unexpected: true }),
          revision_id: workspace.selectedRevision.revisionId,
          state: "succeeded",
          storage_domain_id: workspace.storageDomain.domainId,
          type: "index-source",
          updated_at: recovered?.updatedAt ?? "",
          workspace_id: workspace.workspaceId,
        },
      ],
      { immutable: false },
    );
    await expect(journal.get(operationId)).rejects.toThrow(
      "mutation_journal_malformed",
    );
    await store.shutdownCoordinator();
  });

  test("durable recovery refuses a journal path through an escaping link", async () => {
    const root = await temporary();
    const outside = await temporary();
    await mkdir(path.join(root, ".git"));
    const alias = path.join(root, "alias");
    await symlink(
      outside,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    const externalFile = path.join(outside, "created.bin");
    await writeFile(externalFile, "candidate\n");
    const workspace = fakeWorkspace(root, "escaping-recovery");
    const store = await LanceIntelligenceStore.open(workspace.storageDomain);
    const lifecycle = new LanceMutationLifecycle(store, workspace);
    const operationId = mutationOperationId({
      files: [],
      nonce: "escaping-recovery",
      storageDomainId: workspace.storageDomain.domainId,
      workspaceId: workspace.workspaceId,
    });
    await lifecycle.journal.begin({
      files: [
        {
          candidateSha256: sha256("candidate\n"),
          filePath: path.join(alias, "created.bin"),
          sourceContentBase64: null,
          sourceSha256: null,
        },
      ],
      operationId,
      tool: "file_write",
      workspace,
    });
    await lifecycle.journal.transition(operationId, "recovery-required");
    await expect(lifecycle.recover()).rejects.toThrow(
      "mutation_recovery_required",
    );
    expect(await readFile(externalFile, "utf8")).toBe("candidate\n");
    expect((await lifecycle.journal.get(operationId))?.state).toBe(
      "recovery-required",
    );
    await store.shutdownCoordinator();
  });

  test.skipIf(process.platform !== "win32")(
    "Windows durable recovery rejects unsupported owner metadata before changing bytes",
    async () => {
      const root = await temporary();
      await mkdir(path.join(root, ".git"));
      const file = path.join(root, "value.bin");
      await writeFile(file, "candidate\n");
      const workspace = fakeWorkspace(root, "unsupported-owner");
      const store = await LanceIntelligenceStore.open(workspace.storageDomain);
      const lifecycle = new LanceMutationLifecycle(store, workspace);
      const operationId = mutationOperationId({
        files: [],
        nonce: "unsupported-owner",
        storageDomainId: workspace.storageDomain.domainId,
        workspaceId: workspace.workspaceId,
      });
      await lifecycle.journal.begin({
        files: [
          {
            candidateSha256: sha256("candidate\n"),
            filePath: file,
            sourceContentBase64: Buffer.from("source\n").toString("base64"),
            sourceGid: 0,
            sourceMode: 0o444,
            sourceSha256: sha256("source\n"),
            sourceUid: 0,
          },
        ],
        operationId,
        tool: "file_patch",
        workspace,
      });
      await lifecycle.journal.transition(operationId, "recovery-required");
      await expect(lifecycle.recover()).rejects.toThrow(
        "mutation_recovery_required",
      );
      expect(await readFile(file, "utf8")).toBe("candidate\n");
      await store.shutdownCoordinator();
    },
  );

  test("mode failure restores attributes without an ownership call", async () => {
    const root = await temporary();
    const file = path.join(root, "mode.txt");
    await writeFile(file, "value\n");
    const beforeMode = (await stat(file)).mode & 0o777;
    const chownSpy = spyOn(fsPromises, "chown").mockRejectedValue(
      new Error("ownership unsupported"),
    );
    const chmodSpy = spyOn(fsPromises, "chmod").mockRejectedValueOnce(
      new Error("mode denied"),
    );
    try {
      await expect(applyFileChattr(file, { chmod: 0o444 })).rejects.toThrow(
        "mode denied",
      );
      expect(chownSpy).not.toHaveBeenCalled();
      expect((await stat(file)).mode & 0o777).toBe(beforeMode);
    } finally {
      chmodSpy.mockRestore();
      chownSpy.mockRestore();
    }
  });

  test("lifecycle rejects coordinate drift and persists successful refresh", async () => {
    const root = await temporary();
    await mkdir(path.join(root, ".git"));
    const workspace = fakeWorkspace(root, "d");
    const store = await LanceIntelligenceStore.open(workspace.storageDomain);
    const refresh: typeof refreshMutationIntelligence = async () => ({
      dirtyOverlayId: null,
      generationId: null,
      indexedAt: "2026-09-10T00:00:00.000Z",
      parsedFiles: [],
      skippedFiles: [],
    });
    const lifecycle = new LanceMutationLifecycle(store, workspace, refresh);
    const operationId = mutationOperationId({
      files: [],
      nonce: "two",
      storageDomainId: workspace.storageDomain.domainId,
      workspaceId: workspace.workspaceId,
    });
    await expect(
      lifecycle.begin({
        files: [],
        operationId,
        tool: "file_patch",
        workspace: fakeWorkspace(root, "e"),
      }),
    ).rejects.toThrow("mutation_workspace_mismatch");
    await lifecycle.begin({
      files: [],
      operationId,
      tool: "file_patch",
      workspace,
    });
    await lifecycle.committed(operationId, {
      filePath: path.join(root, "value.ts"),
      sha256: "f".repeat(64),
    });
    expect(
      await lifecycle.complete(operationId, [
        {
          filePath: path.join(root, "value.ts"),
          sha256: "f".repeat(64),
        },
      ]),
    ).toMatchObject({ indexedAt: "2026-09-10T00:00:00.000Z" });
    expect((await lifecycle.journal.get(operationId))?.state).toBe("succeeded");
    await store.shutdownCoordinator();
  });

  test("private refresh pages retain byte-exact sources, deduplicate, and close on disposal", () => {
    const read = (() => {
      using pages = createRefreshPages("2026-09-10T00:00:00.000Z");
      const content = Buffer.alloc(1024 * 1024, 0xff);
      for (const id of ["a", "b", "c", "c"]) {
        pages.artifacts.push({
          artifact_id: id,
          content_bytes: content,
          payload_json: "é",
        });
      }
      content.fill(0);
      const published = [...pages.artifacts.pages()];
      expect(published.map((page) => page.length)).toEqual([1, 1, 1]);
      expect(published.map((page) => page[0]?.artifact_id)).toEqual([
        "a",
        "b",
        "c",
      ]);
      for (const [row] of published) {
        expect(row?.payload_json).toBe("é");
        expect(sha256(row!.content_bytes as Uint8Array)).toBe(
          sha256(Buffer.alloc(1024 * 1024, 0xff)),
        );
      }
      return pages.artifacts.pages;
    })();
    expect(() => read().next()).toThrow();
  });

  test("staged documents release the parser's embedded source and RTF facts before the next read", async () => {
    const root = await temporary();
    await writeFile(
      path.join(root, "a.md"),
      "# Title\n\n\x60\x60\x60ts\nconst marker = 1;\n\x60\x60\x60\n",
    );
    await writeFile(path.join(root, "b.rtf"), "{\\rtf1\\ansi Rich marker.}");
    await writeFile(path.join(root, "c.md"), "# Tail");
    const workspace = await new WorkspaceRegistry().open({
      configurationGeneration: 1,
      directory: root,
      storage: { kind: "explicit", path: await temporary() },
    });
    const store = await LanceIntelligenceStore.open(workspace.storageDomain);
    let release: (() => void) | undefined;
    try {
      await refreshMutationIntelligence({
        readSource: async (file) => {
          release?.();
          return readFile(file, "utf8");
        },
        analyze: async ({ filePath, source }) => {
          const format = filePath.endsWith(".md") ? "markdown" : "rtf";
          const facts = await analyzeDocument({ format, source });
          const nodes = Proxy.revocable(facts.nodes, {});
          release = nodes.revoke;
          return {
            format,
            kind: "document",
            group: "document",
            facts: { ...facts, nodes: nodes.proxy },
          };
        },
        store,
        workspace,
      });
      const syntax = (await store.rows("syntax_facts")).map((row) =>
        JSON.parse(String(row.payload_json)),
      );
      expect(
        syntax.some((facts) =>
          facts.embeddedCode[0]?.source.includes("marker"),
        ),
      ).toBeTrue();
      expect(
        syntax.some((facts) => facts.rtfText?.includes("Rich marker")),
      ).toBeTrue();
    } finally {
      release?.();
      await store.shutdownCoordinator();
    }
  });

  test("independent serial and parallel parses publish byte-identical manifest and artifact payloads", async () => {
    const root = await temporary();
    for (const name of ["a", "b", "c"])
      await writeFile(
        path.join(root, name + ".ts"),
        "export const " + name + " = 1;\n",
      );
    const build = async (parserSlots: number) => {
      const workspace = await new WorkspaceRegistry().open({
        configurationGeneration: 1,
        directory: root,
        storage: { kind: "explicit", path: await temporary() },
      });
      const store = await LanceIntelligenceStore.open(workspace.storageDomain);
      const released = deferred();
      const live = new Set<string>();
      let peak = 0;
      try {
        expect(await store.count("publications")).toBe(0);
        const result = await refreshMutationIntelligence({
          parserSlots,
          readSource: async (file) => {
            const source = await readFile(file, "utf8");
            live.add(source);
            peak = Math.max(peak, live.size);
            return source;
          },
          parse: async (request) => {
            try {
              if (live.size < parserSlots && peak < parserSlots)
                await released.promise;
              else released.resolve();
              return parseSource(request);
            } finally {
              expect(live.delete(request.source)).toBeTrue();
            }
          },
          store,
          workspace,
        });
        expect(live.size).toBe(0);
        expect(peak).toBe(parserSlots);
        const reader = await store.pinLatestGeneration(
          workspace.workspaceId,
          "payload-comparison",
        );
        try {
          expect(result.generationId).toBe(reader.pin.generationId);
          const payloads: string[] = [];
          for (const table of [
            "revision_manifests",
            "artifacts",
            "syntax_facts",
            "relationships",
            "chunks",
          ] as const) {
            const rows = await reader.rows(table);
            expect(rows.length).toBeGreaterThan(0);
            for (const row of rows)
              payloads.push(
                JSON.stringify([
                  table,
                  row.artifact_id,
                  row.payload_json,
                  row.text,
                  row.content_bytes
                    ? sha256(row.content_bytes as Uint8Array)
                    : null,
                ]),
              );
          }
          return payloads.sort();
        } finally {
          await reader.close();
        }
      } finally {
        released.resolve();
        await store.shutdownCoordinator();
      }
    };
    expect(await build(2)).toEqual(await build(1));
  });

  test("refresh rejects drift and pins previous rows after cancellation and late page failure", async () => {
    const root = await temporary();
    const storage = await temporary();
    for (const name of ["a.txt", "b.txt", "c.txt"])
      await writeFile(path.join(root, name), name);
    const workspace = await new WorkspaceRegistry().open({
      configurationGeneration: 1,
      directory: root,
      storage: { kind: "explicit", path: storage },
    });
    const store = await LanceIntelligenceStore.open(workspace.storageDomain);
    try {
      const previous = await refreshMutationIntelligence({ store, workspace });
      await expect(
        refreshMutationIntelligence({
          readSource: async (file) => {
            const before = await readFile(file, "utf8");
            if (file.endsWith("a.txt")) await writeFile(file, "changed");
            return before;
          },
          store,
          workspace,
        }),
      ).rejects.toMatchObject({ code: "intelligence_refresh_pending" });
      expect(await store.count("publications")).toBe(1);
      const original = store.putReservedRowsBatch.bind(store);
      const cancelled = new AbortController();
      let entered = false;
      store.putReservedRowsBatch = (reservation, writes, options) => {
        entered = true;
        cancelled.abort();
        return original(
          reservation,
          writes.map((write) => {
            if (!write.pages) return write;
            return {
              ...write,
              pages() {
                throw new Error("read pages after cancellation");
              },
            };
          }),
          options,
        );
      };
      await expect(
        refreshMutationIntelligence({
          signal: cancelled.signal,
          store,
          workspace,
        }),
      ).rejects.toThrow("intelligence_refresh_aborted");
      expect(entered).toBeTrue();
      const pinned = await store.pinLatestGeneration(
        workspace.workspaceId,
        "prior-reader",
      );
      try {
        const originalBytes = async (reader: typeof pinned) =>
          (await reader.rows("artifacts"))
            .map((row) =>
              JSON.stringify([
                row.artifact_id,
                row.payload_json,
                row.content_bytes
                  ? sha256(row.content_bytes as Uint8Array)
                  : null,
              ]),
            )
            .sort();
        const previousBytes = await originalBytes(pinned);
        expect(previousBytes).toHaveLength(4);
        for (const name of ["first", "second", "third"])
          await writeFile(
            path.join(root, name + ".ts"),
            "export const " + name + " = 1;\n//" + "x".repeat(1024 * 1024),
          );
        let pages = 0;
        store.putReservedRowsBatch = (reservation, writes, options) =>
          original(
            reservation,
            writes.map((write) => {
              if (write.tableName !== "artifacts" || !write.pages) return write;
              const read = write.pages;
              return {
                ...write,
                pages: function* () {
                  for (const page of read()) {
                    pages++;
                    yield page;
                  }
                  throw new Error("late page failure");
                },
              };
            }),
            options,
          );
        await expect(
          refreshMutationIntelligence({ parserSlots: 2, store, workspace }),
        ).rejects.toThrow("late page failure");
        expect(pages).toBeGreaterThanOrEqual(3);
        expect(await originalBytes(pinned)).toEqual(previousBytes);
        const latest = await store.pinLatestGeneration(
          workspace.workspaceId,
          "post-failure-reader",
        );
        try {
          expect(previous.generationId).toBe(latest.pin.generationId);
          expect(await originalBytes(latest)).toEqual(previousBytes);
        } finally {
          await latest.close();
        }
      } finally {
        await pinned.close();
      }
      const publications = await store.rows("publications");
      expect(publications.map((row) => row.state).sort()).toEqual([
        "abandoned",
        "abandoned",
        "published",
      ]);
      expect(
        publications.find((row) => row.state === "published")?.generation_id,
      ).toBe(previous.generationId);
    } finally {
      await store.shutdownCoordinator();
    }
  });

  test("refreshes overlay, syntax facts, and graph rows immediately", async () => {
    const root = await temporary();
    await git(root, "init");
    await git(root, "config", "user.email", "test@example.com");
    await git(root, "config", "user.name", "Test");
    const file = path.join(root, "value.ts");
    const stableFile = path.join(root, "stable.ts");
    const unsupportedFile = path.join(root, "notes.unsupported");
    const documents = new Map([
      ["notes.md", "# Notes\n\nSee [value](./value.ts).\n"],
      ["notes.txt", "Plain text notes.\n"],
      ["notes.rtf", "{\\rtf1\\ansi Rich text notes.}"],
      ["notes.json", '{"title":"JSON notes"}\n'],
      ["notes.jsonc", '{\n  // comment\n  "title": "JSONC notes"\n}\n'],
      ["notes.yaml", "title: YAML notes\n"],
      ["notes.toml", 'title = "TOML notes"\n'],
      ["notes.xml", "<notes><title>XML notes</title></notes>\n"],
      ["notes.html", "<h1>HTML notes</h1>\n"],
      ["notes.mdx", "# MDX notes\n\n<Component />\n"],
    ]);
    await writeFile(file, "export const value = 1;\n");
    await writeFile(stableFile, "export const stable = true;\n");
    await writeFile(unsupportedFile, "plain text\n");
    await Promise.all(
      [...documents].map(([name, content]) =>
        writeFile(path.join(root, name), content),
      ),
    );
    await git(
      root,
      "add",
      "value.ts",
      "stable.ts",
      "notes.unsupported",
      ...documents.keys(),
    );
    await git(root, "commit", "-m", "initial");
    const storagePath = path.join(root, ".index");
    const registry = new WorkspaceRegistry();
    const workspace = await registry.open({
      configurationGeneration: 1,
      directory: root,
      storage: { kind: "explicit", path: storagePath },
    });
    const store = await LanceIntelligenceStore.open(workspace.storageDomain, {
      leaseDurationMs: 60_000,
    });
    await writeFile(
      file,
      "export const value = helper();\nfunction helper() { return 2; }\n",
    );
    const result = await withWorkspaceContext(workspace, () =>
      refreshMutationIntelligence({
        now: () => new Date("2026-09-10T00:00:00.000Z"),
        store,
        workspace,
      }),
    );
    expect(result.dirtyOverlayId).toStartWith("dirty-overlay:v1:");
    expect(result.generationId).toStartWith("generation:v1:");
    const expectedParsedFiles = [
      ...documents.keys(),
      "stable.ts",
      "value.ts",
    ].sort();
    expect(result.parsedFiles).toEqual(expectedParsedFiles);
    expect(await store.count("syntax_facts")).toBe(documents.size + 2);
    expect(await store.count("chunks")).toBeGreaterThan(0);
    expect(await store.count("relationships")).toBeGreaterThan(0);
    expect(await store.count("graph_nodes")).toBeGreaterThan(1);
    expect(await store.count("dirty_overlays")).toBe(1);
    const published = (await store.rows("publications"))[0];
    expect(published?.state).toBe("published");
    const manifest = (await store.rows("revision_manifests")).find(
      (row) => row.artifact_id === published?.manifest_artifact_id,
    );
    const manifestEntries = (
      JSON.parse(String(manifest?.payload_json)) as {
        entries: Array<{ resolvedRelationshipsArtifactId: string | null }>;
      }
    ).entries;
    expect(manifestEntries).toHaveLength(expectedParsedFiles.length);
    expect(
      manifestEntries.every(
        ({ resolvedRelationshipsArtifactId }) =>
          resolvedRelationshipsArtifactId?.startsWith(
            "resolved-relationships:v1:",
          ) === true,
      ),
    ).toBeTrue();
    expect(
      new Set(
        (
          JSON.parse(String(published?.payload_json)) as {
            requiredTables: string[];
          }
        ).requiredTables,
      ),
    ).toEqual(
      new Set([
        "artifacts",
        "syntax_facts",
        "chunks",
        "relationships",
        "dirty_overlays",
        "revision_manifests",
        "graph_nodes",
        "graph_occurrences",
        "graph_edges",
        "graph_evidence",
        "revision_membership",
      ]),
    );

    await writeFile(
      file,
      "export const value = helper();\nfunction helper() { return 3; }\n",
    );
    const finalizePublication = store.finalizePublication.bind(store);
    store.finalizePublication = async () => {
      throw new Error("finalize failed");
    };
    await expect(
      withWorkspaceContext(workspace, () =>
        refreshMutationIntelligence({ store, workspace }),
      ),
    ).rejects.toThrow("finalize failed");
    expect(
      (await store.rows("publications")).map((row) => row.state).sort(),
    ).toEqual(["abandoned", "published"]);
    store.finalizePublication = finalizePublication;

    const readPaths: string[] = [];
    const skipped = await withWorkspaceContext(workspace, () =>
      refreshMutationIntelligence({
        readSource: async (filePath) => {
          readPaths.push(filePath);
          return readFile(filePath, "utf8");
        },
        store,
        workspace,
      }),
    );
    expect(skipped.generationId).toStartWith("generation:v1:");
    expect(skipped.parsedFiles).toEqual(expectedParsedFiles);
    expect(skipped.skippedFiles).toContain("notes.unsupported");
    expect(readPaths).not.toContain(unsupportedFile);

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      withWorkspaceContext(workspace, () =>
        refreshMutationIntelligence({
          signal: aborted.signal,
          store,
          workspace,
        }),
      ),
    ).rejects.toThrow("intelligence_refresh_aborted");

    const publicationCount = await store.count("publications");
    const duringRefresh = new AbortController();
    let reads = 0;
    await expect(
      withWorkspaceContext(workspace, () =>
        refreshMutationIntelligence({
          readSource: async (filePath) => {
            reads += 1;
            duringRefresh.abort();
            return readFile(filePath, "utf8");
          },
          signal: duringRefresh.signal,
          store,
          workspace,
        }),
      ),
    ).rejects.toThrow("intelligence_refresh_aborted");
    expect(reads).toBe(1);
    expect(await store.count("publications")).toBe(publicationCount);
    await store.shutdownCoordinator();
  });
});

describe("mutation recovery edges", () => {
  test("fails closed for malformed locks and handles empty batches", async () => {
    const root = await temporary();
    const file = path.join(root, "missing", "value.ts");
    const lock = await mutationLockPath(file);
    await writeFile(lock, "not-json");
    await expect(acquireFileLock(file)).rejects.toMatchObject({
      code: "lock_record_malformed",
      retryable: false,
    });
    expect(await Bun.file(lock).exists()).toBeTrue();
    await writeFile(lock, JSON.stringify({ createdAt: 1 }));
    await expect(acquireFileLock(file)).rejects.toMatchObject({
      code: "lock_record_malformed",
    });
    await rm(lock);
    await writeFile(lock, "");
    const initialized = await acquireFileLock(file, { pollMs: 5 });
    expect(JSON.parse(await readFile(lock, "utf8"))).toMatchObject({
      token: initialized.token,
    });
    await initialized.release();
    expect(await Bun.file(lock).exists()).toBeFalse();
    await writeFile(lock, "stale");
    await withFencedFileLocks(
      [lock],
      async (leases) => {
        expect(leases).toHaveLength(1);
        await expect(
          acquireFileLock(lock, { deadline: time.now() + 20 }),
        ).rejects.toMatchObject({ code: "lock_deadline" });
        await rm(lock);
      },
      { now: time.now },
    );
    expect(await Bun.file(lock).exists()).toBeFalse();
    expect(await Bun.file(`${lock}.ast-mcp.lock`).exists()).toBeFalse();
    expect(await mutationLockPath(path.join(root, ".hidden"))).toBe(
      path.join(await realpath(root), ".hidden.ast-mcp.lock"),
    );
    const pending = `${lock}.pending-orphan`;
    await writeFile(pending, "orphan");
    const expired = new Date(time.now() - 120_000);
    await utimes(pending, expired, expired);
    const cleanupLease = await acquireFileLock(file);
    await cleanupLease.release();
    expect(await Bun.file(pending).exists()).toBeFalse();

    const stolen = await acquireFileLock(file);
    const replacement = {
      ...JSON.parse(await readFile(lock, "utf8")),
      token: "replacement-owner",
    };
    await writeFile(lock, JSON.stringify(replacement));
    await stolen.release();
    expect(JSON.parse(await readFile(lock, "utf8"))).toMatchObject({
      token: "replacement-owner",
    });
    await rm(lock);

    expect(await withFencedFileLocks([], async (leases) => leases.length)).toBe(
      0,
    );
    clearMutationLockQueuesForTests();
  });

  test("propagates lock filesystem failures and renewal races", async () => {
    const root = await temporary();
    const file = path.join(root, "value.ts");
    const lock = await mutationLockPath(file);
    const denied = Object.assign(new Error("lock filesystem denied"), {
      code: "EACCES",
    });

    const readdir = spyOn(fsPromises, "readdir").mockRejectedValueOnce(denied);
    try {
      await expect(acquireFileLock(file)).rejects.toThrow(
        "lock filesystem denied",
      );
    } finally {
      readdir.mockRestore();
    }

    await writeFile(lock, "record");
    const read = spyOn(Bun, "file").mockImplementationOnce((() => ({
      text: async () => {
        throw denied;
      },
    })) as unknown as typeof Bun.file);
    try {
      await expect(acquireFileLock(file)).rejects.toThrow(
        "lock filesystem denied",
      );
    } finally {
      read.mockRestore();
    }
    await rm(lock);

    const releaseFailure = await acquireFileLock(file);
    const renameFailure = spyOn(fsPromises, "rename").mockRejectedValueOnce(
      denied,
    );
    try {
      await expect(releaseFailure.release()).rejects.toThrow(
        "lock filesystem denied",
      );
    } finally {
      renameFailure.mockRestore();
    }
    await rm(lock, { force: true });

    const raced = await acquireFileLock(file);
    const actualOpen = fsPromises.open.bind(fsPromises);
    const openRace = spyOn(fsPromises, "open").mockImplementation(
      async (...args) => {
        const handle = await actualOpen(...args);
        if (args[0].toString() === raced.lockPath && args[1] === "r+") {
          const active = JSON.parse(await readFile(raced.lockPath, "utf8"));
          await writeFile(
            raced.lockPath,
            JSON.stringify({ ...active, token: "racing-owner" }),
          );
        }
        return handle;
      },
    );
    try {
      await expect(raced.renew()).rejects.toMatchObject({
        code: "lock_fenced",
      });
    } finally {
      openRace.mockRestore();
    }
    await raced.release();
    await rm(lock, { force: true });
  });

  test("restores the moved lock when recovery validation cannot read it", async () => {
    const root = await temporary();
    const file = path.join(root, "unreadable-recovery.ts");
    const owner = await acquireFileLock(file, {
      now: () => 1_000,
      leaseMs: 100,
    });
    const abandoned = await readFile(owner.lockPath, "utf8");
    await owner.release();
    await writeFile(owner.lockPath, abandoned);
    const actualFile = Bun.file;
    const denied = Object.assign(new Error("moved lock unreadable"), {
      code: "EACCES",
    });
    const read = spyOn(Bun, "file").mockImplementation(((target: string) => {
      if (String(target).startsWith(owner.lockPath + ".stale-"))
        return {
          text: async () => {
            throw denied;
          },
        };
      return actualFile(target);
    }) as typeof Bun.file);
    try {
      await expect(acquireFileLock(file, { now: () => 1_200 })).rejects.toThrow(
        "moved lock unreadable",
      );
      expect(JSON.parse(await readFile(owner.lockPath, "utf8")).token).toBe(
        owner.token,
      );
    } finally {
      read.mockRestore();
      await owner.release();
    }
  });

  test("recovers torn renewal tails and rejects changed frame identities", async () => {
    for (const kind of ["torn", "checksum", "identity", "initial"] as const) {
      const root = await temporary();
      const file = path.join(root, "torn-renewal.ts");
      let clock = 1_000;
      const owner = await acquireFileLock(file, {
        leaseMs: 100,
        now: () => clock,
      });
      let successor: Awaited<ReturnType<typeof acquireFileLock>> | undefined;
      clock = 1_050;
      await owner.renew();
      await owner.fence();
      const source = await readFile(owner.lockPath, "utf8");
      const initial = JSON.parse(source.split("\n")[0]!);
      const renewed = {
        ...initial,
        expiresAt: 10_000,
        ...(kind === "identity" ? { token: "foreign-frame-owner" } : {}),
      };
      const frame = JSON.stringify({
        record: renewed,
        sha256:
          kind === "checksum" ? "invalid" : sha256(JSON.stringify(renewed)),
      });
      await owner.release();
      await writeFile(
        owner.lockPath,
        kind === "initial"
          ? "malformed\n" + frame + "\n"
          : source + frame + (kind === "torn" ? "" : "\n"),
      );
      try {
        if (kind === "identity" || kind === "initial") {
          await expect(
            acquireFileLock(file, { now: () => 1_200, pollMs: 5 }),
          ).rejects.toMatchObject({ code: "lock_record_malformed" });
          await writeFile(owner.lockPath, source);
        } else {
          successor = await acquireFileLock(file, { now: () => 1_200 });
          await successor.fence();
          await expect(owner.fence()).rejects.toMatchObject({
            code: "lock_fenced",
          });
        }
      } finally {
        await owner.release();
        await successor?.release();
      }
    }
  });

  test("keeps the lock pathname occupied during renewal", async () => {
    const root = await temporary();
    const file = path.join(root, "renewal-vacancy.ts");
    const owner = await acquireFileLock(file, {
      now: () => 1_000,
      leaseMs: 1_000,
    });
    const actualRename = fsPromises.rename.bind(fsPromises);
    let intruder: Awaited<ReturnType<typeof acquireFileLock>> | undefined;
    const rename = spyOn(fsPromises, "rename").mockImplementation(
      async (source, target) => {
        await actualRename(source, target);
        if (
          source.toString() === owner.lockPath &&
          target.toString().includes(".stale-")
        ) {
          intruder = await acquireFileLock(file, { now: () => 1_050 });
        }
      },
    );
    try {
      await owner.renew();
      await owner.fence();
      expect(intruder).toBeUndefined();
    } finally {
      rename.mockRestore();
      await owner.release();
      await intruder?.release();
      await rm(owner.lockPath, { force: true });
    }
  });

  test("does not replace a newer owner through a displaced renewal handle", async () => {
    const root = await temporary();
    const file = path.join(root, "renewal-inode.ts");
    const owner = await acquireFileLock(file, {
      now: () => 1_000,
      leaseMs: 1_000,
    });
    const displaced = owner.lockPath + ".displaced";
    const actualOpen = fsPromises.open.bind(fsPromises);
    let raced = false;
    const open = spyOn(fsPromises, "open").mockImplementation(
      async (...args) => {
        const handle = await actualOpen(...args);
        if (
          !raced &&
          args[0].toString() === owner.lockPath &&
          args[1] === "r+"
        ) {
          raced = true;
          await fsPromises.rename(owner.lockPath, displaced);
          const previous = JSON.parse(await readFile(displaced, "utf8"));
          await writeFile(
            owner.lockPath,
            JSON.stringify({
              ...previous,
              token: "newer-owner",
            }),
          );
        }
        return handle;
      },
    );
    try {
      await expect(owner.renew()).rejects.toMatchObject({
        code: "lock_fenced",
      });
      expect(raced).toBeTrue();
      expect(JSON.parse(await readFile(owner.lockPath, "utf8")).token).toBe(
        "newer-owner",
      );
    } finally {
      open.mockRestore();
      await owner.release();
      await rm(owner.lockPath, { force: true });
    }
  });

  test("preserves a lease renewed between expired-lock inspection and removal", async () => {
    for (const replacementPublished of [false, true]) {
      const root = await temporary();
      const file = path.join(root, "renewal-race.ts");
      let ownerClock = 1_000;
      const owner = await acquireFileLock(file, {
        leaseMs: 100,
        now: () => ownerClock,
      });
      ownerClock = 1_050;
      const abandoned = await readFile(owner.lockPath, "utf8");
      await owner.release();
      await writeFile(owner.lockPath, abandoned);
      const abort = new AbortController();
      const actualRename = fsPromises.rename.bind(fsPromises);
      let raced = false;
      const rename = spyOn(fsPromises, "rename").mockImplementation(
        async (source, target) => {
          if (
            !raced &&
            source.toString() === owner.lockPath &&
            target.toString().includes(".stale-")
          ) {
            raced = true;
            const expired = JSON.parse(await readFile(source, "utf8"));
            await writeFile(
              source,
              JSON.stringify({ ...expired, expiresAt: 1_150 }),
            );
            await actualRename(source, target);
            if (replacementPublished) {
              const renewed = JSON.parse(await readFile(target, "utf8"));
              await writeFile(
                owner.lockPath,
                JSON.stringify({
                  ...renewed,
                  token: "third-party-owner",
                }),
              );
            }
            abort.abort();
            return;
          }
          await actualRename(source, target);
        },
      );
      try {
        await expect(
          acquireFileLock(file, {
            now: () => 1_101,
            signal: abort.signal,
          }),
        ).rejects.toMatchObject({ code: "lock_aborted" });
        expect(raced).toBeTrue();
        const record = JSON.parse(await readFile(owner.lockPath, "utf8"));
        expect(record.expiresAt).toBe(1_150);
        expect(record.token).toBe(
          replacementPublished ? "third-party-owner" : owner.token,
        );
        if (replacementPublished) {
          const tombstones = (await fsPromises.readdir(root)).filter((name) =>
            name.includes(".stale-"),
          );
          expect(tombstones).toHaveLength(1);
          expect(
            JSON.parse(await readFile(path.join(root, tombstones[0]!), "utf8"))
              .token,
          ).toBe(owner.token);
          await expect(owner.fence()).rejects.toMatchObject({
            code: "lock_fenced",
          });
        } else {
          expect(record.token).toBe(owner.token);
        }
      } finally {
        rename.mockRestore();
        await owner.release();
        await rm(owner.lockPath, { force: true });
      }
    }
  });

  test("renews active leases and fences expired renewal", async () => {
    const root = await temporary();
    const file = path.join(root, "value.ts");
    let clock = 1_000;
    await withFencedFileLock(
      file,
      async (lease) => {
        const initialExpiry = lease.expiresAt;
        const renewed = deferred<void>();
        const original = lease.renew.bind(lease);
        const renewal = spyOn(lease, "renew").mockImplementation(async () => {
          await original();
          renewed.resolve();
        });
        try {
          clock += 500;
          await time.advanceBy(500);
          await renewed.promise;
          await lease.fence();
          expect(lease.expiresAt).toBe(initialExpiry + 500);
        } finally {
          renewal.mockRestore();
        }
      },
      { leaseMs: 1_500, now: () => clock },
    );

    clock = 1_000;
    const expired = await acquireFileLock(file, {
      leaseMs: 100,
      now: () => clock,
    });
    clock = 1_101;
    await expect(expired.renew()).rejects.toMatchObject({
      code: "lock_fenced",
    });
    await expired.release();
    await expect(expired.renew()).rejects.toMatchObject({
      code: "lock_fenced",
    });
  });

  test("cancels while waiting on an active owner", async () => {
    const root = await temporary();
    const file = path.join(root, "value.ts");
    let clock = 1_000;
    const held = await acquireFileLock(file, {
      leaseMs: 100,
      now: () => clock,
    });
    clock = 1_050;
    expect(held.expiresAt).toBe(1_100);
    await held.renew();
    expect(held.expiresAt).toBe(1_150);
    const abort = new AbortController();
    const registered = Promise.withResolvers<void>();
    const addListener = abort.signal.addEventListener.bind(abort.signal);
    const registration = spyOn(
      abort.signal,
      "addEventListener",
    ).mockImplementation(
      (...args: Parameters<AbortSignal["addEventListener"]>) => {
        addListener(...args);
        if (args[0] === "abort") registered.resolve();
      },
    );
    try {
      const waiting = acquireFileLock(file, {
        now: () => clock,
        pollMs: 60_000,
        signal: abort.signal,
      });
      await registered.promise;
      abort.abort();
      await expect(waiting).rejects.toMatchObject({
        code: "lock_aborted",
        retryable: false,
      });
      await held.fence();
      expect(
        JSON.parse((await readFile(held.lockPath, "utf8")).split("\n")[0]!)
          .token,
      ).toBe(held.token);
    } finally {
      registration.mockRestore();
      await held.release();
    }
    const replacement = await acquireFileLock(file, { now: () => clock });
    try {
      expect(replacement.token).not.toBe(held.token);
      await replacement.fence();
      await expect(held.fence()).rejects.toMatchObject({ code: "lock_fenced" });
    } finally {
      await replacement.release();
    }
  });

  test("records lifecycle failure paths and unknown operations", async () => {
    const root = await temporary();
    await mkdir(path.join(root, ".git"));
    const workspace = fakeWorkspace(root, "f");
    const store = await LanceIntelligenceStore.open(workspace.storageDomain);
    const failure = Object.assign(new Error("index failed"), {
      code: "index_failed",
    });
    const lifecycle = new LanceMutationLifecycle(store, workspace, async () => {
      throw failure;
    });
    const operationId = mutationOperationId({
      files: [],
      nonce: "failure",
      storageDomainId: workspace.storageDomain.domainId,
      workspaceId: workspace.workspaceId,
    });
    await expect(
      lifecycle.committed(`job:v1:${"a".repeat(64)}`, {
        filePath: path.join(root, "none"),
        sha256: "a".repeat(64),
      }),
    ).rejects.toThrow("mutation_operation_unknown");
    await expect(
      lifecycle.complete(`job:v1:${"a".repeat(64)}`, []),
    ).rejects.toThrow("mutation_operation_unknown");
    await lifecycle.begin({
      files: [],
      operationId,
      tool: "file_patch",
      workspace,
    });
    await expect(lifecycle.complete(operationId, [])).rejects.toThrow(
      "index failed",
    );
    expect((await lifecycle.journal.get(operationId))?.state).toBe(
      "recovery-required",
    );
    await lifecycle.failed(operationId, failure);
    await lifecycle.rolledBack(operationId);
    const literalOperationId = mutationOperationId({
      files: [],
      nonce: "literal-failure",
      storageDomainId: workspace.storageDomain.domainId,
      workspaceId: workspace.workspaceId,
    });
    await lifecycle.begin({
      files: [],
      operationId: literalOperationId,
      tool: "file_patch",
      workspace,
    });
    await lifecycle.failed(literalOperationId, "literal");
    await lifecycle.rolledBack(literalOperationId);
    expect((await lifecycle.journal.get(operationId))?.state).toBe(
      "rolled-back",
    );
    await store.shutdownCoordinator();
  });

  test("restores and verifies durable interrupted mutation material", async () => {
    const root = await temporary();
    await mkdir(path.join(root, ".git"));
    const workspace = fakeWorkspace(root, "durable-recovery");
    const store = await LanceIntelligenceStore.open(workspace.storageDomain);
    const lifecycle = new LanceMutationLifecycle(store, workspace);
    const restoredPath = path.join(root, "restored.bin");
    const removedPath = path.join(root, "created.bin");
    const source = Buffer.from([0, 255, 1, 2]);
    const candidate = Buffer.from([3, 254, 4, 5]);
    await writeFile(restoredPath, candidate);
    await writeFile(removedPath, candidate);
    await chmod(restoredPath, 0o600);
    const originalOwner = await stat(restoredPath);
    const ownershipSupported =
      process.platform !== "win32" &&
      process.getuid !== undefined &&
      process.getgid !== undefined;
    const sourceMode = process.platform === "win32" ? 0o444 : 0o640;
    const operationId = mutationOperationId({
      files: [],
      nonce: "durable-recovery",
      storageDomainId: workspace.storageDomain.domainId,
      workspaceId: workspace.workspaceId,
    });
    await lifecycle.journal.begin({
      files: [
        {
          candidateSha256: sha256(candidate),
          filePath: restoredPath,
          sourceContentBase64: source.toString("base64"),
          sourceGid: ownershipSupported ? originalOwner.gid : null,
          sourceMode,
          sourceSha256: sha256(source),
          sourceUid: ownershipSupported ? originalOwner.uid : null,
        },
        {
          candidateSha256: sha256(candidate),
          filePath: removedPath,
          sourceContentBase64: null,
          sourceGid: null,
          sourceMode: null,
          sourceSha256: null,
          sourceUid: null,
        },
      ],
      operationId,
      tool: "file_patch",
      workspace,
    });
    await lifecycle.journal.committed(operationId, {
      filePath: restoredPath,
      sha256: sha256(candidate),
    });
    await lifecycle.journal.committed(operationId, {
      filePath: removedPath,
      sha256: sha256(candidate),
    });
    await lifecycle.journal.transition(operationId, "recovery-required");
    await lifecycle.recover();
    expect(await readFile(restoredPath)).toEqual(source);
    const restoredMetadata = await stat(restoredPath);
    if (process.platform === "win32")
      expect(restoredMetadata.mode & 0o222).toBe(0);
    else expect(restoredMetadata.mode & 0o777).toBe(sourceMode);
    if (ownershipSupported) {
      expect(restoredMetadata.uid).toBe(originalOwner.uid);
      expect(restoredMetadata.gid).toBe(originalOwner.gid);
    }
    expect(await Bun.file(removedPath).exists()).toBeFalse();
    expect((await lifecycle.journal.get(operationId))?.state).toBe("recovered");

    const partialOperationId = mutationOperationId({
      files: [],
      nonce: "durable-attribute-partial",
      storageDomainId: workspace.storageDomain.domainId,
      workspaceId: workspace.workspaceId,
    });
    await lifecycle.journal.begin({
      files: [
        {
          candidateSha256: sha256(source),
          filePath: restoredPath,
          sourceContentBase64: source.toString("base64"),
          sourceGid: ownershipSupported ? originalOwner.gid : null,
          sourceMode,
          sourceSha256: sha256(source),
          sourceUid: ownershipSupported ? originalOwner.uid : null,
        },
      ],
      operationId: partialOperationId,
      tool: "file_chattr",
      workspace,
    });
    await lifecycle.journal.committed(partialOperationId, {
      filePath: restoredPath,
      sha256: sha256(source),
    });
    await chmod(restoredPath, 0o600);
    await lifecycle.journal.transition(partialOperationId, "failed");
    await lifecycle.recover();
    const recoveredAttributes = await stat(restoredPath);
    if (process.platform === "win32")
      expect(recoveredAttributes.mode & 0o222).toBe(0);
    else expect(recoveredAttributes.mode & 0o777).toBe(sourceMode);
    if (ownershipSupported) {
      expect(recoveredAttributes.uid).toBe(originalOwner.uid);
      expect(recoveredAttributes.gid).toBe(originalOwner.gid);
    }
    expect((await lifecycle.journal.get(partialOperationId))?.state).toBe(
      "recovered",
    );

    const mismatchOperationId = mutationOperationId({
      files: [],
      nonce: "durable-recovery-mismatch",
      storageDomainId: workspace.storageDomain.domainId,
      workspaceId: workspace.workspaceId,
    });
    await chmod(restoredPath, 0o600);
    await writeFile(restoredPath, "unrecognized concurrent bytes");
    await lifecycle.journal.begin({
      files: [
        {
          candidateSha256: sha256(candidate),
          filePath: restoredPath,
          sourceContentBase64: source.toString("base64"),
          sourceMode,
          sourceSha256: sha256(source),
        },
      ],
      operationId: mismatchOperationId,
      tool: "file_patch",
      workspace,
    });
    await lifecycle.journal.committed(mismatchOperationId, {
      filePath: restoredPath,
      sha256: sha256(candidate),
    });
    await expect(lifecycle.recover()).rejects.toThrow(
      "mutation_recovery_required",
    );
    expect((await lifecycle.journal.get(mismatchOperationId))?.state).toBe(
      "recovery-required",
    );
    expect(await readFile(restoredPath, "utf8")).toBe(
      "unrecognized concurrent bytes",
    );
    await lifecycle.journal.transition(mismatchOperationId, "rolled-back");
    await store.shutdownCoordinator();
  });

  test("does not recover another active request or initialize unused intelligence", async () => {
    const root = await temporary();
    const workspace = fakeWorkspace(root, "serialized");
    const filePath = path.join(root, "source.txt");
    await writeFile(filePath, "original");
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const first = withWorkspaceContext(workspace, () =>
      withLanceMutationLifecycle(async () => {
        const lifecycle = activeMutationLifecycle() as LanceMutationLifecycle;
        const operationId = mutationOperationId({
          files: [],
          nonce: "active-request",
          storageDomainId: workspace.storageDomain.domainId,
          workspaceId: workspace.workspaceId,
        });
        await lifecycle.begin({
          files: [
            {
              candidateSha256: sha256("candidate"),
              filePath,
              sourceContentBase64: Buffer.from("original").toString("base64"),
              sourceSha256: sha256("original"),
            },
          ],
          operationId,
          tool: "file_patch",
          workspace,
        });
        await writeFile(filePath, "candidate");
        await lifecycle.committed(operationId, {
          filePath,
          sha256: sha256("candidate"),
        });
        entered.resolve();
        await finish.promise;
        const result = await lifecycle.complete(operationId, []);
        expect(result.generationId).toBeNull();
        expect(result.parsedFiles).toEqual([]);
      }),
    );
    await entered.promise;
    const abort = new AbortController();
    const waiting = withWorkspaceContext(workspace, () =>
      withLanceMutationLifecycle(
        async () => {
          throw new Error("concurrent recovery entered an active transaction");
        },
        { signal: abort.signal },
      ),
    );
    try {
      abort.abort();
      await expect(waiting).rejects.toMatchObject({ code: "lock_aborted" });
      expect(await readFile(filePath, "utf8")).toBe("candidate");
    } finally {
      finish.resolve();
      await first;
    }
    await withWorkspaceContext(workspace, () =>
      withLanceMutationLifecycle(async () => {
        expect(await readFile(filePath, "utf8")).toBe("candidate");
      }),
    );
  });

  test("recovers orphaned transactions after workspace identity changes", async () => {
    const root = await temporary();
    const workspace = fakeWorkspace(root, "before-reopen");
    const reopened = fakeWorkspace(root, "after-reopen");
    const otherRoot = await temporary();
    const otherWorkspace = {
      ...fakeWorkspace(otherRoot, "other-worktree"),
      storageDomain: workspace.storageDomain,
    };
    const filePath = path.join(root, "orphan.txt");
    const otherFile = path.join(otherRoot, "other.txt");
    await writeFile(filePath, "candidate");
    await writeFile(otherFile, "other candidate");
    const store = await LanceIntelligenceStore.open(workspace.storageDomain);
    const lifecycle = new LanceMutationLifecycle(store, workspace);
    const operationId = mutationOperationId({
      files: [],
      nonce: "orphan",
      storageDomainId: workspace.storageDomain.domainId,
      workspaceId: workspace.workspaceId,
    });
    const otherId = mutationOperationId({
      files: [],
      nonce: "other-orphan",
      storageDomainId: workspace.storageDomain.domainId,
      workspaceId: otherWorkspace.workspaceId,
    });
    await lifecycle.journal.begin({
      files: [
        {
          candidateSha256: sha256("candidate"),
          filePath,
          sourceContentBase64: Buffer.from("original").toString("base64"),
          sourceSha256: sha256("original"),
        },
      ],
      operationId,
      tool: "file_patch",
      workspace,
    });
    await lifecycle.journal.begin({
      files: [
        {
          candidateSha256: sha256("other candidate"),
          filePath: otherFile,
          sourceContentBase64: Buffer.from("other original").toString("base64"),
          sourceSha256: sha256("other original"),
        },
      ],
      operationId: otherId,
      tool: "file_patch",
      workspace: otherWorkspace,
    });
    try {
      const replacement = new LanceMutationLifecycle(store, {
        ...reopened,
        storageDomain: workspace.storageDomain,
      });
      await replacement.recover();
      expect(await readFile(filePath, "utf8")).toBe("original");
      expect(await readFile(otherFile, "utf8")).toBe("other candidate");
      expect((await lifecycle.journal.get(operationId))?.state).toBe(
        "recovered",
      );
      expect((await lifecycle.journal.get(otherId))?.state).toBe("running");
    } finally {
      await store.shutdownCoordinator();
    }
  });

  test("bounds recovery file-lock waits and rejects ambiguous legacy checkout ownership", async () => {
    const root = await realpath(await temporary());
    const workspace = fakeWorkspace(root, "recovery-wait");
    const reopened = fakeWorkspace(root, "legacy-reopen");
    const filePath = path.join(root, "blocked.txt");
    await writeFile(filePath, "candidate");
    const store = await LanceIntelligenceStore.open(workspace.storageDomain);
    const operationId = mutationOperationId({
      files: [],
      nonce: "recovery-wait",
      storageDomainId: workspace.storageDomain.domainId,
      workspaceId: workspace.workspaceId,
    });
    const abort = new AbortController();
    const lifecycle = new LanceMutationLifecycle(store, workspace, undefined, {
      signal: abort.signal,
      deadline: time.now() + 100,
    });
    await lifecycle.journal.begin({
      files: [
        {
          candidateSha256: sha256("candidate"),
          filePath,
          sourceContentBase64: Buffer.from("original").toString("base64"),
          sourceSha256: sha256("original"),
        },
      ],
      operationId,
      tool: "file_patch",
      workspace,
    });
    const lease = await acquireFileLock(filePath);
    const polling = deferred<void>();
    const originalAcquire = transactionLockRuntime.acquireTransactionLock;
    let registration: { mockRestore(): void } | undefined;
    const acquire = spyOn(
      transactionLockRuntime,
      "acquireTransactionLock",
    ).mockImplementation((identity, options) => {
      if (options?.signal) {
        const signal = options.signal;
        const add = signal.addEventListener.bind(signal);
        registration = spyOn(signal, "addEventListener").mockImplementation(
          (...args: Parameters<AbortSignal["addEventListener"]>) => {
            add(...args);
            if (args[0] === "abort") polling.resolve();
          },
        );
      }
      return originalAcquire(identity, options);
    });
    try {
      const recovering = lifecycle.recover().catch((error: unknown) => error);
      await polling.promise;
      await time.advanceBy(100);
      expect(await recovering).toMatchObject({
        message: "mutation_recovery_required",
      });
      expect(await readFile(filePath, "utf8")).toBe("candidate");
      const record = await lifecycle.journal.get(operationId);
      expect(record?.state).toBe("recovery-required");
      const rows = await store.rows("jobs");
      const row = rows.find((row) => row.job_id === operationId)!;
      const legacy = JSON.parse(String(row.payload_json));
      delete legacy.checkoutRoot;
      await store.putRows(
        "jobs",
        [{ ...row, payload_json: JSON.stringify(legacy) }],
        { immutable: false },
      );
      const replacement = new LanceMutationLifecycle(store, reopened);
      await expect(replacement.recover()).rejects.toThrow(
        "mutation_recovery_scope_unknown",
      );
      expect(await readFile(filePath, "utf8")).toBe("candidate");
    } finally {
      registration?.mockRestore();
      acquire.mockRestore();
      abort.abort();
      await lease.release();
      await store.shutdownCoordinator();
    }
  });

  test("cooperatively aborts slow refreshes before rolling back guarded file changes", async () => {
    const root = await realpath(await temporary());
    const workspace = fakeWorkspace(root, "refresh-timeout");
    const filePath = path.join(root, "notes.txt");
    await writeFile(filePath, "before");
    const store = await LanceIntelligenceStore.open(workspace.storageDomain);
    let stopped = false;
    const refreshEntered = deferred<void>();
    const lifecycle = new LanceMutationLifecycle(
      store,
      workspace,
      async ({ signal }) => {
        await new Promise<void>((resolve) => {
          signal!.addEventListener(
            "abort",
            () => {
              stopped = true;
              resolve();
            },
            { once: true },
          );
          refreshEntered.resolve();
        });
        signal!.throwIfAborted();
        throw new Error("refresh did not abort");
      },
      { refreshTimeoutMs: 20 },
    );
    try {
      const pending = withConfig(
        {
          cwd: root,
          env: { AST_MCP_ROOTS: root, AST_MCP_ALLOW_EXTERNAL_ROOTS: "1" },
        },
        () =>
          withWorkspaceContext(workspace, () =>
            withMutationLifecycle(lifecycle, () =>
              patchFiles({
                [filePath]: {
                  aiderBlocks: [{ search: "before", replace: "after" }],
                  expectedSha256: sha256("before"),
                  patchStrategy: "aider_block",
                },
              }),
            ),
          ),
      ).catch((error: unknown) => error);
      await refreshEntered.promise;
      await time.advanceBy(20);
      expect(await pending).toMatchObject({
        code: "intelligence_refresh_timeout",
        retryable: true,
      });
      expect(stopped).toBeTrue();
      expect(await readFile(filePath, "utf8")).toBe("before");
      expect(await lifecycle.journal.unfinished()).toEqual([]);
    } finally {
      await store.shutdownCoordinator();
    }
  });

  test("schedules freshness when an indexed workspace identity changes", async () => {
    const root = await temporary();
    await git(root, "init");
    await git(root, "config", "user.email", "test@example.com");
    await git(root, "config", "user.name", "Test");
    const filePath = path.join(root, "value.ts");
    await writeFile(filePath, "export const original = true;");
    await git(root, "add", "value.ts");
    await git(root, "commit", "-m", "initial");
    const workspace = await new WorkspaceRegistry().open({
      configurationGeneration: 1,
      directory: root,
      storage: {
        kind: "explicit",
        path: path.join(await temporary(), "index"),
      },
    });
    const store = await LanceIntelligenceStore.open(workspace.storageDomain);
    let initialGeneration: string | null = null;
    try {
      initialGeneration = (
        await refreshMutationIntelligence({ store, workspace })
      ).generationId;
    } finally {
      await store.shutdownCoordinator();
    }
    await writeFile(filePath, "export const dirty = true;");
    const reopened = await new WorkspaceRegistry().open({
      configurationGeneration: 2,
      directory: root,
      storage: workspace.storageDomain.placement,
    });
    expect(reopened.workspaceId).not.toBe(workspace.workspaceId);
    expect(reopened.dirtyOverlayId).not.toBe(workspace.dirtyOverlayId);
    expect(initialGeneration).not.toBeNull();
    const schedule = spyOn(
      deferredRefresh,
      "scheduleMutationRefresh",
    ).mockImplementation(() => undefined);
    try {
      await withWorkspaceContext(reopened, () =>
        withLanceMutationLifecycle(async () => {
          const lifecycle = activeMutationLifecycle() as LanceMutationLifecycle;
          const operationId = mutationOperationId({
            files: [],
            nonce: "indexed",
            storageDomainId: reopened.storageDomain.domainId,
            workspaceId: reopened.workspaceId,
          });
          await lifecycle.begin({
            files: [],
            operationId,
            tool: "file_patch",
            workspace: reopened,
          });
          await writeFile(filePath, "export const updated = true;");
          const result = await lifecycle.complete(operationId, []);
          expect(result).toMatchObject({
            generationId: null,
            parsedFiles: [],
            refreshPending: true,
          });
        }),
      );
      expect(schedule).toHaveBeenCalledTimes(1);
      expect(schedule.mock.calls[0]?.[1]).toMatchObject({
        inFlight: false,
        journal: "sqlite-v1",
      });
    } finally {
      schedule.mockRestore();
    }
    expect(await git(root, "status", "--porcelain")).not.toContain(
      "ast-mcp-transaction",
    );
  });

  test("previews do not open a store or recover unfinished transactions", async () => {
    const workspace = fakeWorkspace(await temporary(), "preview");
    const openStore = spyOn(LanceIntelligenceStore, "open").mockImplementation(
      async () => {
        throw new Error("preview opened intelligence storage");
      },
    );
    try {
      expect(
        await withWorkspaceContext(workspace, () =>
          withLanceMutationLifecycle(async () => "preview", { preview: true }),
        ),
      ).toBe("preview");
      expect(openStore).not.toHaveBeenCalled();
    } finally {
      openStore.mockRestore();
    }
  });

  test("renews acquired ownership after acquisition cancellation and deadline", async () => {
    const root = await temporary();
    const file = path.join(root, "owned.txt");
    let clock = time.now();
    const abort = new AbortController();
    const lease = await acquireFileLock(file, {
      deadline: clock + 50,
      leaseMs: 1_000,
      now: () => clock,
      signal: abort.signal,
    });
    try {
      clock += 100;
      abort.abort();
      await lease.renew();
      await lease.fence();
      expect(lease.expiresAt).toBe(clock + 1_000);
    } finally {
      await lease.release();
    }
  });

  test("removes abort listeners after each bounded lock poll", async () => {
    const root = await temporary();
    const file = path.join(root, "waiting.txt");
    const lease = await acquireFileLock(file);
    const abort = new AbortController();
    const entered = deferred<void>();
    const original = abort.signal.addEventListener.bind(abort.signal);
    const added = spyOn(abort.signal, "addEventListener").mockImplementation(
      (...args: Parameters<AbortSignal["addEventListener"]>) => {
        original(...args);
        entered.resolve();
      },
    );
    const removed = spyOn(abort.signal, "removeEventListener");
    try {
      const pending = acquireFileLock(file, {
        deadline: time.now() + 50,
        pollMs: 5,
        signal: abort.signal,
      }).catch((error: unknown) => error);
      await entered.promise;
      await time.advanceBy(5);
      await time.advanceBy(45);
      expect(await pending).toMatchObject({ code: "lock_deadline" });
      expect(added.mock.calls.length).toBeGreaterThan(1);
      expect(removed.mock.calls.length).toBe(added.mock.calls.length);
    } finally {
      added.mockRestore();
      removed.mockRestore();
      await lease.release();
    }
  });

  test("installs a Lance lifecycle for each workspace request", async () => {
    expect(
      await withLanceMutationLifecycle(async () => "without-workspace"),
    ).toBe("without-workspace");
    const root = await temporary();
    await mkdir(path.join(root, ".git"));
    const workspace = fakeWorkspace(root, "request");
    expect(
      await withWorkspaceContext(workspace, () =>
        withLanceMutationLifecycle(
          async () =>
            activeMutationLifecycle() instanceof LanceMutationLifecycle,
        ),
      ),
    ).toBeTrue();
    expect(activeMutationLifecycle()).toBeNull();

    const configured = new RecordingLifecycle();
    configureMutationLifecycle(configured);
    expect(
      await withWorkspaceContext(workspace, () =>
        withLanceMutationLifecycle(async () => activeMutationLifecycle()),
      ),
    ).toBe(configured);
    configureMutationLifecycle(null);
  });

  test("isolates concurrent request lifecycles", async () => {
    const first = new RecordingLifecycle();
    const second = new RecordingLifecycle();
    const entered = deferred<void>();
    const released = deferred<void>();
    const seen = await Promise.all([
      withMutationLifecycle(first, async () => {
        entered.resolve();
        await released.promise;
        return activeMutationLifecycle();
      }),
      withMutationLifecycle(second, async () => {
        await entered.promise;
        released.resolve();
        return activeMutationLifecycle();
      }),
    ]);
    expect(seen).toEqual([first, second]);
    expect(activeMutationLifecycle()).toBeNull();
  });

  test("keeps lifecycle restoration scoped", () => {
    const first = new RecordingLifecycle();
    const second = new RecordingLifecycle();
    const restore = configureMutationLifecycle(first);
    expect(activeMutationLifecycle()).toBe(first);
    configureMutationLifecycle(second);
    restore();
    expect(activeMutationLifecycle()).toBe(second);
    configureMutationLifecycle(null);
    expect(activeMutationLifecycle()).toBeNull();
  });
});

describe("Case alias locking", () => {
  test.skipIf(process.platform !== "darwin" && process.platform !== "win32")(
    "absent case aliases share one batch lease",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-case-alias-"));
      try {
        await withFencedFileLocks(
          [path.join(root, "Missing.ts"), path.join(root, "missing.ts")],
          async (leases) => {
            expect(leases).toHaveLength(1);
            await leases[0]!.fence();
          },
          { deadline: time.now() + 200 },
        );
        expect(
          await mutationTransactionLockPath(path.join(root, "Checkout")),
        ).toBe(await mutationTransactionLockPath(path.join(root, "checkout")));
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("Concurrent journal updates", () => {
  test("concurrent journal objects preserve every commit and the final transition", async () => {
    const identity = (kind: string) =>
      createIdentity(kind, { name: "journal-concurrency" });
    const files = ["left.ts", "right.ts"].map((name) => ({
      candidateSha256: "b".repeat(64),
      committedDeleted: false,
      committedSha256: null,
      filePath: path.join(process.cwd(), name),
      sourceContentBase64: "YQ==",
      sourceGid: null,
      sourceMode: null,
      sourceSha256: "a".repeat(64),
      sourceUid: null,
    }));
    const record: MutationJournalRecord = {
      attempt: 0,
      checkoutRoot: process.cwd(),
      createdAt: "2026-10-22T00:00:00.000Z",
      errorCode: null,
      files,
      operationId: identity("job"),
      revisionId: identity("revision"),
      schemaVersion: "ast-mcp.mutation-journal.v1",
      state: "running",
      storageDomainId: identity("storage-domain"),
      tool: "file_patch",
      updatedAt: "2026-10-22T00:00:00.000Z",
      workspaceId: identity("workspace"),
    };
    let payload = JSON.stringify(record);
    let failNextRead = false;
    const store = {
      storagePath: identity("journal-store"),
      async rows() {
        if (failNextRead) {
          failNextRead = false;
          throw new Error("journal read failed");
        }
        const observed = payload;
        // Force overlapping reads to observe the same state without serialization.
        await Promise.resolve();
        return [{ payload_json: observed }];
      },
      async putRows(_name: unknown, rows: { payload_json: string }[]) {
        payload = rows[0]!.payload_json;
      },
    } as unknown as LanceIntelligenceStore;
    const left = new LanceMutationJournal(store);
    const right = new LanceMutationJournal(store);
    await Promise.all([
      left.committed(record.operationId, {
        filePath: files[0]!.filePath,
        sha256: "b".repeat(64),
      }),
      right.committed(record.operationId, {
        filePath: files[1]!.filePath,
        sha256: "c".repeat(64),
      }),
      left.transition(record.operationId, "refreshing"),
    ]);
    const result = await left.get(record.operationId);
    expect(result?.files.map((file) => file.committedSha256)).toEqual([
      "b".repeat(64),
      "c".repeat(64),
    ]);
    expect(result?.state).toBe("refreshing");
    expect(result?.attempt).toBe(3);
    failNextRead = true;
    await expect(left.transition(record.operationId, "failed")).rejects.toThrow(
      "journal read failed",
    );
    await right.transition(record.operationId, "succeeded");
    expect((await left.get(record.operationId))?.state).toBe("succeeded");
  });
});

describe("Lease metadata validation", () => {
  test("pending metadata sync failures clean unpublished artifacts and release OS ownership", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "ast-mcp-pending-failure-"),
    );
    const lockRoot = await fsPromises.realpath(root);
    const original = fsPromises.open;
    const failure = new Error("metadata sync failed");
    const open = spyOn(fsPromises, "open").mockImplementation((async (
      ...args: Parameters<typeof fsPromises.open>
    ) => {
      const handle = await original(...args);
      if (
        String(args[0]).startsWith(lockRoot) &&
        String(args[0]).includes(".pending-")
      )
        handle.sync = async () => {
          throw failure;
        };
      return handle;
    }) as typeof fsPromises.open);
    try {
      await expect(acquireFileLock(path.join(root, "target"))).rejects.toBe(
        failure,
      );
      expect(await fsPromises.readdir(root)).toEqual([
        ".ast-mcp-mutation-locks",
      ]);
      open.mockRestore();
      const next = await acquireFileLock(path.join(root, "target"));
      await next.fence();
      await next.release();
    } finally {
      open.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("release preserves malformed metadata and allows recovery after repair", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "ast-mcp-release-failure-"),
    );
    const target = path.join(root, "target");
    const owner = await acquireFileLock(target);
    const original = await readFile(owner.lockPath, "utf8");
    try {
      await writeFile(owner.lockPath, "malformed");
      await expect(owner.release()).rejects.toMatchObject({
        code: "lock_record_malformed",
      });
      expect(await readFile(owner.lockPath, "utf8")).toBe("malformed");
      await writeFile(owner.lockPath, original);
      const next = await acquireFileLock(target);
      await next.release();
    } finally {
      await owner.release();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("malformed renewal frames are ignored while invalid initial record types fail closed", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "ast-mcp-record-validation-"),
    );
    const target = path.join(root, "target");
    const owner = await acquireFileLock(target, { leaseMs: 60_000 });
    const lockPath = owner.lockPath;
    const initial = await readFile(lockPath, "utf8");
    await owner.release();
    try {
      await writeFile(lockPath, initial + "\n{invalid}\n");
      const recovered = await acquireFileLock(target);
      await recovered.fence();
      await recovered.release();
      const invalid = { ...JSON.parse(initial), pid: "invalid" };
      await writeFile(lockPath, JSON.stringify(invalid));
      await expect(acquireFileLock(target)).rejects.toMatchObject({
        code: "lock_record_malformed",
      });
      expect(await readFile(lockPath, "utf8")).toBe(JSON.stringify(invalid));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an expired file owner cannot renew and inner acquisition deadlines remain enforced", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-lock-clock-"));
    let now = time.now();
    const owner = await acquireFileLock(path.join(root, "target"), {
      now: () => now,
      leaseMs: 100,
    });
    try {
      now += 101;
      await expect(owner.renew()).rejects.toMatchObject({
        code: "lock_fenced",
      });
      await expect(
        acquireFileLock(path.join(root, "other"), {
          now: () => now + 60_000,
          deadline: time.now() + 30_000,
        }),
      ).rejects.toMatchObject({ code: "lock_deadline" });
      await writeFile(path.join(root, "file"), "value");
      await expect(
        mutationLockPath(path.join(root, "file", "nested")),
      ).rejects.toThrow();
    } finally {
      await owner.release();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Process ownership recovery", () => {});

describe("Private checkout lock namespace", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
    );
  });
  async function temporary() {
    const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-lock-root-"));
    roots.push(root);
    return root;
  }

  test("creates an account-private lock directory", async () => {
    const home = await temporary();
    const directory = await ensureMutationLockDirectory({
      homedir: home,
      uid: os.userInfo().uid,
    });
    const metadata = await lstat(directory);
    expect(metadata.isDirectory()).toBe(true);
    if (process.platform !== "win32") expect(metadata.mode & 0o777).toBe(0o700);
  });

  test.each(["symlink", "public"] as const)(
    "rejects an unsafe %s lock directory",
    async (kind) => {
      if (kind === "public" && process.platform === "win32") return;
      const home = await temporary();
      const directory = path.join(home, ".ast-mcp-mutation-locks");
      if (kind === "symlink")
        await symlink(await temporary(), directory, "dir");
      else {
        await mkdir(directory, { mode: 0o700 });
        await chmod(directory, 0o755);
      }
      await expect(
        ensureMutationLockDirectory({ homedir: home, uid: os.userInfo().uid }),
      ).rejects.toMatchObject({ code: "mutation_lock_directory_unsafe" });
    },
  );

  test("fails closed when account lookup fails", async () => {
    const lookup = spyOn(Bun, "spawn").mockImplementation(() => {
      throw new Error("account lookup failed");
    });
    try {
      await expect(readSystemAccount()).rejects.toMatchObject({
        code: "mutation_lock_account_unavailable",
      });
    } finally {
      lookup.mockRestore();
    }
  });
});

describe("Account-scoped recovery", () => {
  test.each(["legacy", "foreign"] as const)(
    "preserves a future-dated %s lease until its actual expiry",
    async (kind) => {
      const root = await temporary();
      const target = path.join(root, "target");
      const lease = await acquireFileLock(target, { leaseMs: 60_000 });
      const record = JSON.parse(await readFile(lease.lockPath, "utf8"));
      await lease.release();
      if (kind === "foreign" && process.platform === "win32")
        record.accountId = "foreign-account";
      if (kind === "legacy") {
        delete record.protocol;
        delete record.accountId;
      }
      const original = JSON.stringify(record);
      await writeFile(lease.lockPath, original);
      const actual = fsPromises.lstat;
      const inspect = spyOn(fsPromises, "lstat").mockImplementation((async (
        ...args: Parameters<typeof fsPromises.lstat>
      ) => {
        const metadata = await actual(...args);
        if (kind === "foreign" && String(args[0]) === lease.lockPath)
          metadata.uid = Number(metadata.uid) + 1;
        return metadata;
      }) as typeof fsPromises.lstat);
      try {
        await expect(
          acquireFileLock(target, { deadline: time.now() + 50, pollMs: 5 }),
        ).rejects.toMatchObject({ code: "lock_deadline" });
        expect(await readFile(lease.lockPath, "utf8")).toBe(original);
        const next = await acquireFileLock(target, {
          now: () => record.expiresAt + 1,
        });
        await next.fence();
        await next.release();
      } finally {
        inspect.mockRestore();
      }
    },
  );
});

test("retries when a stale record disappears before its ownership inspection", async () => {
  const root = await temporary();
  const target = path.join(root, "disappearing.txt");
  const first = await acquireFileLock(target);
  const initial = await readFile(first.lockPath, "utf8");
  await first.release();
  await writeFile(first.lockPath, initial);
  const actual = fsPromises.lstat;
  let removed = false;
  const inspect = spyOn(fsPromises, "lstat").mockImplementation((async (
    ...args: Parameters<typeof fsPromises.lstat>
  ) => {
    if (!removed && String(args[0]) === first.lockPath) {
      removed = true;
      await rm(first.lockPath);
    }
    return actual(...args);
  }) as typeof fsPromises.lstat);
  try {
    const next = await acquireFileLock(target);
    await next.fence();
    await next.release();
    expect(removed).toBe(true);
  } finally {
    inspect.mockRestore();
  }
});

describe("Shared mutation metadata placement", () => {
  test("keeps configured project guards outside deletable source ancestors", async () => {
    const root = await temporary();
    await writeFile(path.join(root, "ast-mcp.toml"), "version = 1\n");
    const target = path.join(root, "nested", "deeper", "target.txt");
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "source");
    const database = await mutationSharedDatabasePath(target);
    expect(path.dirname(database)).toBe(
      path.join(await realpath(root), ".ast-mcp-locks"),
    );
    const owner = await acquireFileLock(target);
    await owner.release();
    expect(await fsPromises.readdir(path.dirname(target))).toEqual([
      "target.txt",
    ]);
    expect(await mutationSharedDatabasePath(target)).toBe(database);
    expect(await mutationSharedDatabasePath(root)).not.toBe(database);
  });

  test.each(["directory", "worktree"] as const)(
    "uses %s Git metadata ahead of a configuration marker",
    async (kind) => {
      const root = await temporary();
      await writeFile(path.join(root, "ast-mcp.toml"), "version = 1\n");
      const metadata =
        kind === "directory"
          ? path.join(root, ".git")
          : path.join(root, "metadata");
      await mkdir(metadata);
      if (kind === "worktree")
        await writeFile(path.join(root, ".git"), "gitdir: metadata\n");
      const database = await mutationSharedDatabasePath(
        path.join(root, "missing", "target"),
      );
      expect(path.dirname(database)).toBe(
        path.join(await realpath(metadata), "ast-mcp-locks"),
      );
      expect(await mutationSharedDatabasePath(root)).not.toBe(database);
    },
  );

  test("keeps unmarked external guard files in one reserved parent directory", async () => {
    const root = await temporary();
    const database = await mutationSharedDatabasePath(
      path.join(root, "missing", "target"),
    );
    expect(path.dirname(database)).toBe(
      path.join(await realpath(root), ".ast-mcp-mutation-locks"),
    );
    expect(await mutationSharedDatabasePath(path.join(root, "other"))).not.toBe(
      database,
    );
  });

  test.each(["malformed", "oversized", "symlink", "missing-target"] as const)(
    "rejects an unsafe %s Git marker",
    async (kind) => {
      const root = await temporary();
      const marker = path.join(root, ".git");
      if (kind === "symlink") await symlink(await temporary(), marker, "dir");
      else
        await writeFile(
          marker,
          kind === "oversized"
            ? "x".repeat(4097)
            : kind === "missing-target"
              ? "gitdir: missing"
              : "invalid",
        );
      await expect(
        mutationSharedDatabasePath(path.join(root, "target")),
      ).rejects.toThrow();
    },
  );

  test("rejects occupied coordination directories and excessive ancestor depth", async () => {
    const root = await temporary();
    await writeFile(path.join(root, ".ast-mcp-mutation-locks"), "foreign");
    await expect(
      mutationSharedDatabasePath(path.join(root, "target")),
    ).rejects.toThrow("Unsafe mutation coordination directory");
    await expect(
      mutationSharedDatabasePath(
        path.join(root, ...Array(257).fill("a"), "target"),
      ),
    ).rejects.toThrow("ancestor limit");
  });
});
