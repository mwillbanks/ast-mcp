import { expect, mock, spyOn, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { withConfig } from "../../src/config/index.ts";
import {
  createIdentity,
  INTELLIGENCE_SCHEMA_VERSION,
} from "../../src/intelligence/contracts/common.ts";
import type { PublicationGeneration } from "../../src/intelligence/contracts/storage.ts";
import * as markers from "../../src/intelligence/mutation/experimental-deferred-refresh.ts";
import * as freshness from "../../src/intelligence/mutation/freshness.ts";
import {
  activeMutationLifecycle,
  withMutationLifecycle,
} from "../../src/intelligence/mutation/lifecycle.ts";
import {
  acquireLegacyFileGuard,
  lockPathIdentity,
  mutationLockPath,
  withFencedFileLock,
} from "../../src/intelligence/mutation/locks.ts";
import { privateMutationJournalLocation } from "../../src/intelligence/mutation/private-journal.ts";
import {
  assertPublishedMutationGeneration,
  mutationTransactionLockPath,
  observeMutationIndex,
  tryUnindexedPatchPublication,
  withDeferredIndexPublication,
  withFreshMutationRead,
  withLanceMutationLifecycle,
  withMutationIndexObserver,
} from "../../src/intelligence/mutation/service.ts";
import type { MutationRefreshResult } from "../../src/intelligence/mutation/types.ts";
import { LanceIntelligenceStore } from "../../src/intelligence/storage/store.ts";
import * as git from "../../src/intelligence/workspace/git.ts";
import {
  withWorkspaceContext,
  WorkspaceRegistry,
  type WorkspaceHandle,
} from "../../src/intelligence/workspace/index.ts";
import { withCheckoutAdmission } from "../../src/runtime/checkout-admission.ts";
import { deleteFilesSafely } from "../../src/runtime/file-delete.ts";
import { sha256 } from "../../src/runtime/hash.ts";
import {
  acquireMutationCoordination,
  canUseTemporaryMutationCoordination,
} from "../../src/runtime/mutation-coordination.ts";
import * as transactionLocks from "../../src/runtime/transaction-lock.ts";
import { acquireTransactionLock } from "../../src/runtime/transaction-lock.ts";
import { MOCK_EPOCH } from "../support/mock-time.ts";

async function withAdmittedWriter<T>(
  workspace: WorkspaceHandle,
  transaction: string,
  operation: () => Promise<T>,
  tryOnly = false,
): Promise<T> {
  const options = { deadline: Date.now() + 10_000, tryOnly };
  if (!canUseTemporaryMutationCoordination(workspace.checkoutRoot))
    return withCheckoutAdmission(transaction, options, operation);

  const lease = await acquireMutationCoordination(
    "checkout:" + transaction,
    options,
  );
  try {
    await lease.fence();
    return await operation();
  } finally {
    await lease.release();
  }
}

const publishedAt = new Date(MOCK_EPOCH).toISOString();
const pendingError = { code: "intelligence_refresh_pending", retryable: true };

function publication(
  workspace: WorkspaceHandle,
  label: string,
): PublicationGeneration {
  return {
    generationId: createIdentity("generation", { label }),
    immutable: true,
    manifestArtifactId: createIdentity("revision-manifest", { label }),
    publishedAt,
    revisionId: workspace.selectedRevision.revisionId,
    schemaVersion: INTELLIGENCE_SCHEMA_VERSION,
    state: "published",
    storageDomainId: workspace.storageDomain.domainId,
    tableVersions: [],
    workspaceId: workspace.workspaceId,
  };
}

function refreshResult(generationId: string | null): MutationRefreshResult {
  return {
    dirtyOverlayId: null,
    generationId,
    indexedAt: publishedAt,
    parsedFiles: [],
    skippedFiles: [],
  };
}

async function publishFixture(
  finalize: freshness.MutationRefreshFinalizer | undefined,
  generation: PublicationGeneration,
) {
  if (!finalize) throw new Error("Working publication omitted its fence");
  const result = await finalize(async () => generation);
  return refreshResult(result.generationId);
}

async function withPublicationFixture(
  run: (fixture: {
    alternate: WorkspaceHandle;
    checkout: string;
    transaction: string;
    workspace: WorkspaceHandle;
    scheduled: Array<Parameters<typeof markers.scheduleMutationRefresh>>;
  }) => Promise<void>,
) {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "ast-mcp-publication-boundaries-")),
  );
  const scheduled: Array<Parameters<typeof markers.scheduleMutationRefresh>> =
    [];
  const scheduler = spyOn(
    markers,
    "scheduleMutationRefresh",
  ).mockImplementation((...args) => {
    scheduled.push(args);
  });
  let transaction: string | undefined;
  let journal: string | undefined;
  try {
    const checkout = path.join(root, "checkout");
    await mkdir(checkout);
    await writeFile(path.join(checkout, "ast-mcp.toml"), "version = 2\n");
    const registry = new WorkspaceRegistry();
    const options = { configurationGeneration: 1, directory: checkout };
    const workspace = await registry.open({
      ...options,
      storage: { kind: "explicit", path: path.join(root, "index") },
    });
    const alternate = await registry.open({
      ...options,
      storage: { kind: "explicit", path: path.join(root, "alternate") },
    });
    const lock = await mutationTransactionLockPath(checkout);
    transaction = lock;
    journal = (
      await privateMutationJournalLocation(
        lock,
        workspace.storageDomain.domainId,
      )
    ).storagePath;
    const home = path.join(root, "config");
    await withConfig(
      { cwd: checkout, home, env: { APPDATA: home, XDG_CONFIG_HOME: home } },
      () =>
        withWorkspaceContext(workspace, () =>
          run({
            alternate,
            checkout,
            transaction: lock,
            workspace,
            scheduled,
          }),
        ),
    );
  } finally {
    scheduler.mockRestore();
    if (transaction)
      for (const suffix of [".refresh.json", ".refresh.json.tmp"])
        await rm(transaction + suffix, { force: true });
    if (journal)
      for (const suffix of ["", "-journal", "-wal", "-shm"])
        await rm(journal + suffix, { force: true });
    await rm(root, { recursive: true, force: true });
  }
}

test("explicit publication requires its fence and strict reads reject intervening writes", async () => {
  await withPublicationFixture(
    async ({ transaction, workspace, scheduled }) => {
      expect(await observeMutationIndex(workspace)).toEqual({ pending: false });
      const generation = publication(workspace, "initial");
      await expect(
        withDeferredIndexPublication(workspace, async () =>
          refreshResult(generation.generationId),
        ),
      ).rejects.toMatchObject(pendingError);
      expect(await markers.readRefreshState(transaction)).toMatchObject({
        kind: "pending",
        inFlight: false,
      });
      await expect(
        withFreshMutationRead(workspace, async () => {
          throw new Error("A pending read entered");
        }),
      ).rejects.toMatchObject(pendingError);

      const result = await withDeferredIndexPublication(workspace, (finalize) =>
        publishFixture(finalize, generation),
      );
      expect(result.generationId).toBe(generation.generationId);
      expect(
        await withFreshMutationRead(
          workspace,
          async (generationId) => generationId,
        ),
      ).toBe(generation.generationId);
      assertPublishedMutationGeneration(
        generation.generationId,
        result.generationId ?? undefined,
      );
      expect(() =>
        assertPublishedMutationGeneration(generation.generationId, undefined),
      ).toThrow("Working intelligence requires a fresh index");

      const clean = await markers.readRefreshState(transaction);
      if (clean?.kind !== "clean")
        throw new Error("Publication did not become visible");
      await expect(
        withFreshMutationRead(workspace, async (generationId) => {
          expect(generationId).toBe(generation.generationId);
          await markers.markRefreshPending(
            transaction,
            ["edited.ts"],
            clean.scope,
            clean.storageScope,
          );
          return "stale result";
        }),
      ).rejects.toMatchObject(pendingError);
      expect(scheduled.at(-1)?.[1]).toMatchObject({
        paths: ["edited.ts"],
        publishedGenerationId: generation.generationId,
      });
    },
  );
});

test("non-Git reads require a matching content fingerprint", async () => {
  await withPublicationFixture(async ({ checkout, transaction, workspace }) => {
    const source = path.join(checkout, "source.ts");
    const first = publication(workspace, "first");
    const mt = new Date(MOCK_EPOCH);
    await writeFile(source, "export const state = 1;\n");
    await utimes(source, mt, mt);
    await withDeferredIndexPublication(workspace, (finalize) =>
      publishFixture(finalize, first),
    );
    expect(await observeMutationIndex(workspace)).toMatchObject({
      pending: false,
      generationId: first.generationId,
    });

    const before = await stat(source);
    await expect(
      withFreshMutationRead(workspace, async () => {
        await writeFile(source, "export const state = 2;\n");
        await utimes(source, mt, mt);
        const after = await stat(source);
        expect(after.size).toBe(before.size);
        expect(after.mtimeMs).toBe(before.mtimeMs);
      }),
    ).rejects.toMatchObject(pendingError);
    const stale = {
      pending: true,
      requiresRefresh: true,
      generationId: first.generationId,
    };
    expect(await observeMutationIndex(workspace)).toMatchObject(stale);
    await expect(
      withFreshMutationRead(workspace, async () => {
        throw new Error("Stale index read entered");
      }),
    ).rejects.toMatchObject(pendingError);

    const previous = await markers.readRefreshState(transaction);
    if (previous?.kind !== "clean") throw new Error("Missing initial marker");
    const legacy = await markers.markRefreshPending(
      transaction,
      [],
      previous.scope,
      previous.storageScope,
    );
    await markers.markRefreshPublished(
      transaction,
      legacy.epoch,
      first.generationId,
    );
    expect(await observeMutationIndex(workspace)).toMatchObject(stale);

    const current = publication(workspace, "current");
    await withDeferredIndexPublication(workspace, (finalize) =>
      publishFixture(finalize, current),
    );
    expect(await withFreshMutationRead(workspace, async (id) => id)).toBe(
      current.generationId,
    );
  });
});

test("explicit index build waits outside writer admission for another storage scope", async () => {
  await withPublicationFixture(
    async ({ alternate, transaction, workspace }) => {
      const release = Promise.withResolvers<void>();
      const staged = Promise.withResolvers<void>();
      const firstGeneration = publication(workspace, "first scope");
      const nextGeneration = publication(alternate, "second scope");
      const first = withDeferredIndexPublication(
        workspace,
        async (finalize) => {
          staged.resolve();
          await release.promise;
          return publishFixture(finalize, firstGeneration);
        },
      );
      const ready = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
      const abort = new AbortController();
      let requests = 0;
      let observing = false;
      let cancelled: Promise<MutationRefreshResult> | undefined;
      let next: Promise<MutationRefreshResult> | undefined;
      const acquire = acquireTransactionLock;
      const spy = spyOn(
        transactionLocks,
        "acquireTransactionLock",
      ).mockImplementation((...args: Parameters<typeof acquire>) => {
        const result = acquire(...args);
        if (observing && args[0] === transaction + ".refresh-job")
          ready[requests++]?.resolve();
        return result;
      });
      try {
        await Promise.race([staged.promise, first]);
        observing = true;
        cancelled = withDeferredIndexPublication(
          alternate,
          async () => {
            throw new Error("Cancelled publication entered");
          },
          abort.signal,
        );
        void cancelled.catch(() => undefined);
        await Promise.race([ready[0]!.promise, cancelled]);
        next = withDeferredIndexPublication(alternate, (finalize) =>
          publishFixture(finalize, nextGeneration),
        );
        void next.catch(() => undefined);
        await Promise.race([ready[1]!.promise, next]);
        await withAdmittedWriter(workspace, transaction, async () => {}, true);
        abort.abort();
        await expect(cancelled).rejects.toMatchObject({ code: "lock_aborted" });
        release.resolve();
        expect(await first).toMatchObject({
          generationId: firstGeneration.generationId,
        });
        expect(await next).toMatchObject({
          generationId: nextGeneration.generationId,
        });
        expect(await observeMutationIndex(alternate)).toMatchObject({
          pending: false,
          generationId: nextGeneration.generationId,
        });
      } finally {
        abort.abort();
        release.resolve();
        spy.mockRestore();
        await Promise.allSettled([first, cancelled, next]);
      }
    },
  );
});

test("explicit refresh schedules another attempt when working content changes before staging", async () => {
  await withPublicationFixture(
    async ({ transaction, workspace, scheduled }) => {
      const drift = new freshness.RefreshContentChanged();
      await expect(
        withDeferredIndexPublication(workspace, async () => {
          throw drift;
        }),
      ).rejects.toBe(drift);
      const pending = await markers.readRefreshState(transaction);
      if (pending?.kind !== "pending")
        throw new Error("Missing refresh marker");
      expect(pending.inFlight).toBe(false);
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]?.[1]).toEqual(pending);
    },
  );
});

test("a deferred job recovers an in-flight epoch and retries transient contention", async () => {
  await withPublicationFixture(
    async ({ transaction, workspace, scheduled }) => {
      const original = publication(workspace, "original");
      await withDeferredIndexPublication(workspace, (finalize) =>
        publishFixture(finalize, original),
      );

      const operationId = createIdentity("job", {
        checkout: workspace.checkoutRoot,
        label: "refresh",
      });
      await withLanceMutationLifecycle(async () => {
        const lifecycle = activeMutationLifecycle();
        if (!lifecycle) throw new Error("Write did not enroll its journal");
        await lifecycle.begin({
          files: [],
          operationId,
          tool: "file_patch",
          workspace,
        });
        expect(await lifecycle.complete(operationId, [])).toMatchObject({
          generationId: null,
          refreshPending: true,
        });
      });
      const previous = scheduled.at(-1);
      if (!previous)
        throw new Error("Terminal write omitted the scheduled refresh");
      const [, ready, work] = previous;
      const claim = await acquireTransactionLock(transaction + ".refresh-job");
      try {
        expect(await work(ready)).toBe("retry");
      } finally {
        claim.release();
      }

      const transient = spyOn(freshness, "refreshMutationIntelligence");
      try {
        transient.mockRejectedValueOnce(
          Object.assign(new Error("Store busy"), {
            code: "coordinator_unavailable",
          }),
        );
        expect(await work(ready)).toBe("retry");
        transient.mockRejectedValueOnce(
          Object.assign(new Error("Writer busy"), { code: "lock_busy" }),
        );
        expect(await work(ready)).toBe("retry");
        transient.mockRejectedValueOnce(new freshness.RefreshContentChanged());
        expect(await work(ready)).toBe("retry");
        expect(await markers.readRefreshState(transaction)).toEqual(ready);
        const unknown = new Error("Unexpected refresh failure");
        transient.mockRejectedValueOnce(unknown);
        await expect(work(ready)).rejects.toBe(unknown);
        expect(await markers.readRefreshState(transaction)).toEqual(ready);

        const pending = await markers.markRefreshPending(
          transaction,
          ["again.ts"],
          ready.scope,
          ready.storageScope,
          { inFlight: true },
        );
        expect(await observeMutationIndex(workspace)).toMatchObject({
          epoch: pending.epoch,
          pending: true,
          generationId: original.generationId,
        });
        const recovery = scheduled.at(-1);
        if (!recovery || recovery[1].epoch !== pending.epoch)
          throw new Error("The recovery epoch did not reach the scheduler");
        const next = publication(workspace, "recovered");
        transient.mockImplementationOnce(({ finalize }) =>
          publishFixture(finalize, next),
        );
        await recovery[2](pending);
        expect(await markers.readRefreshState(transaction)).toMatchObject({
          kind: "clean",
          journal: "sqlite-v1",
          publishedGenerationId: next.generationId,
        });
        const refreshes = transient.mock.calls.length;
        await work(ready);
        expect(transient).toHaveBeenCalledTimes(refreshes);
      } finally {
        transient.mockRestore();
      }
    },
  );
});

test("a changed scope rebuilds and an unrelated storage domain cannot recover the checkout", async () => {
  await withPublicationFixture(
    async ({ alternate, transaction, workspace, scheduled }) => {
      const generation = publication(workspace, "configuration");
      await withDeferredIndexPublication(workspace, (finalize) =>
        publishFixture(finalize, generation),
      );
      const clean = await markers.readRefreshState(transaction);
      if (clean?.kind !== "clean")
        throw new Error("Initial generation did not publish");
      const olderScope = sha256("different configuration");
      const old = await markers.markRefreshPending(
        transaction,
        [],
        olderScope,
        clean.storageScope,
      );
      await markers.markRefreshPublished(
        transaction,
        old.epoch,
        generation.generationId,
      );
      expect(await observeMutationIndex(workspace)).toMatchObject({
        pending: true,
      });
      const transition = scheduled.at(-1);
      if (!transition)
        throw new Error("Scope change did not schedule a transition");
      const [, ticket, work, scope] = transition;
      expect(ticket.scope).toBe(olderScope);
      expect(scope).toBe(clean.scope);
      expect(ticket.paths).toBeNull();

      const refresh = spyOn(
        freshness,
        "refreshMutationIntelligence",
      ).mockImplementationOnce(({ finalize }) =>
        publishFixture(finalize, generation),
      );
      try {
        await work(ticket);
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(await markers.readRefreshState(transaction)).toMatchObject({
          kind: "clean",
          scope: clean.scope,
          publishedGenerationId: generation.generationId,
        });
      } finally {
        refresh.mockRestore();
      }

      const unfinished = await markers.markRefreshPending(
        transaction,
        ["half-written.ts"],
        clean.scope,
        clean.storageScope,
        { inFlight: true },
      );
      await expect(
        withDeferredIndexPublication(alternate, async () => {
          throw new Error(
            "Unrelated storage recovered another checkout journal",
          );
        }),
      ).rejects.toMatchObject(pendingError);
      await expect(
        withWorkspaceContext(alternate, () =>
          withLanceMutationLifecycle(async () => {
            throw new Error(
              "Unrelated storage started a write during recovery",
            );
          }),
        ),
      ).rejects.toMatchObject(pendingError);
      expect(await markers.readRefreshState(transaction)).toEqual(unfinished);
    },
  );
});

test("explicit refresh yields its publication fence to the admitted writer", async () => {
  await withPublicationFixture(
    async ({ transaction, workspace, scheduled }) => {
      const generation = publication(workspace, "contended");
      const publish = async () => {
        throw new Error(
          "A queued publication must never commit under another writer",
        );
      };
      await expect(
        withDeferredIndexPublication(workspace, async (finalize) => {
          if (!finalize)
            throw new Error("Working publication omitted its fence");
          await withAdmittedWriter(workspace, transaction, () =>
            finalize(publish),
          );
          return refreshResult(generation.generationId);
        }),
      ).rejects.toMatchObject(pendingError);

      const pending = await markers.readRefreshState(transaction);
      if (pending?.kind !== "pending")
        throw new Error("The admitted writer did not leave a pending refresh");
      expect(pending.inFlight).toBeFalse();
      expect(scheduled.at(-1)?.[1]).toEqual(pending);
      expect(
        await withDeferredIndexPublication(workspace, (finalize) =>
          publishFixture(finalize, generation),
        ),
      ).toMatchObject({ generationId: generation.generationId });
    },
  );
});

test("external source edits and configuration changes fence off staged publication", async () => {
  await withPublicationFixture(
    async ({ checkout, transaction, workspace, scheduled }) => {
      const generation = publication(workspace, "staged");
      const configPath = path.join(checkout, "ast-mcp.toml");
      const source = path.join(checkout, "source.ts");
      await writeFile(source, "export const state = 1;\n");
      await expect(
        withDeferredIndexPublication(workspace, async (finalize) => {
          if (!finalize)
            throw new Error("Working publication omitted its fence");
          const before = await markers.readRefreshState(transaction);
          if (before?.kind !== "pending")
            throw new Error("Publication did not mark its epoch");
          await writeFile(source, "export const state = 2;\n");
          try {
            await finalize(async () => {
              throw new Error("A stale workspace reached publication");
            });
          } finally {
            const after = await markers.readRefreshState(transaction);
            expect(after?.epoch).not.toBe(before.epoch);
            expect(after).toMatchObject({ kind: "pending", inFlight: false });
          }
          return refreshResult(generation.generationId);
        }),
      ).rejects.toMatchObject(pendingError);
      const pending = await markers.readRefreshState(transaction);
      if (pending?.kind !== "pending")
        throw new Error("The source edit did not leave a pending refresh");
      expect(scheduled.at(-1)?.[1]).toEqual(pending);

      const previous = await markers.readRefreshState(transaction);
      await expect(
        withDeferredIndexPublication(workspace, async (finalize) => {
          if (!finalize)
            throw new Error("Working publication omitted its fence");
          await writeFile(
            configPath,
            'version = 2\n[workspace]\nworktrees = "ignore"\n',
          );
          await finalize(async () => {
            throw new Error("Stale configuration reached publication");
          });
          return refreshResult(generation.generationId);
        }),
      ).rejects.toMatchObject(pendingError);
      expect(await markers.readRefreshState(transaction)).toEqual(previous);
    },
  );
});

test.skipIf(process.platform === "win32")(
  "delete rolls back private files after removing their names from a sticky directory",
  async () => {
    await withPublicationFixture(async ({ checkout }) => {
      const directory = path.join(checkout, "sticky");
      await mkdir(directory);
      await chmod(directory, 0o1777);
      const first = path.join(directory, "first.txt");
      const second = path.join(directory, "second.txt");
      await writeFile(first, "first", { mode: 0o600 });
      await writeFile(second, "second", { mode: 0o600 });
      const completionFailure = new Error("Simulated failed delete completion");
      const committed: string[] = [];
      await expect(
        withMutationLifecycle(
          {
            begin: async () => {},
            committed: async (_id, file) => {
              committed.push(file.filePath);
            },
            complete: async () => {
              throw completionFailure;
            },
            failed: async () => {},
            rolledBack: async () => {},
          },
          () =>
            deleteFilesSafely({
              [first]: { expectedSha256: sha256("first") },
              [second]: { expectedSha256: sha256("second") },
            }),
        ),
      ).rejects.toBe(completionFailure);
      expect(committed).toEqual([first, second]);
      expect(await readFile(first, "utf8")).toBe("first");
      expect(await readFile(second, "utf8")).toBe("second");
      expect((await stat(first)).mode & 0o777).toBe(0o600);
      expect((await stat(second)).mode & 0o777).toBe(0o600);
    });
  },
);

test.each([false, true])(
  "an interrupted SQLite mutation rolls back before reads (shared source mode: %s)",
  async (restoreSharedMode) => {
    await withPublicationFixture(
      async ({ checkout, transaction, workspace, scheduled }) => {
        const filePath = path.join(checkout, "partially-written.ts");
        const source = "export const value = 1;\n";
        const candidate = "export const value = 2;\n";
        const parent = path.join(checkout, "created-parent");
        await mkdir(parent);
        if (process.platform !== "win32")
          await chmod(parent, restoreSharedMode ? 0o700 : 0o1777);
        const created = path.join(parent, "created.ts");
        await writeFile(filePath, source);
        const sourceMode =
          process.platform === "win32"
            ? null
            : restoreSharedMode
              ? 0o664
              : 0o600;
        if (sourceMode !== null) await chmod(filePath, sourceMode);
        const operationId = createIdentity("job", {
          checkout,
          label: "interrupted",
        });
        const interruption = new Error("Simulated writer interruption");
        await expect(
          withLanceMutationLifecycle(async () => {
            const lifecycle = activeMutationLifecycle();
            if (!lifecycle) throw new Error("Write did not enroll SQLite");
            await lifecycle.begin({
              files: [
                {
                  candidateSha256: sha256(candidate),
                  filePath: created,
                  sourceContentBase64: null,
                  sourceSha256: null,
                },
                {
                  candidateSha256: sha256(candidate),
                  filePath,
                  sourceContentBase64: Buffer.from(source).toString("base64"),
                  sourceMode,
                  sourceSha256: sha256(source),
                },
              ],
              operationId,
              tool: "file_patch",
              workspace,
            });
            await writeFile(created, candidate, { mode: 0o600 });
            await lifecycle.committed(operationId, {
              filePath: created,
              sha256: sha256(candidate),
            });
            await writeFile(filePath, candidate);
            if (sourceMode !== null) await chmod(filePath, 0o644);
            await lifecycle.committed(operationId, {
              filePath,
              sha256: sha256(candidate),
            });
            throw interruption;
          }),
        ).rejects.toBe(interruption);
        expect(await readFile(filePath, "utf8")).toBe(candidate);
        expect(await readFile(created, "utf8")).toBe(candidate);
        expect(await observeMutationIndex(workspace)).toMatchObject({
          pending: true,
        });
        expect(scheduled).toHaveLength(0);

        const interrupted = await markers.readRefreshState(transaction);
        if (interrupted?.kind !== "pending")
          throw new Error("Interrupted operation did not enroll a marker");
        // A ready marker alone cannot bypass a nonterminal durable journal.
        await markers.markRefreshReady(transaction, interrupted.epoch);
        const eligible =
          canUseTemporaryMutationCoordination(checkout) &&
          canUseTemporaryMutationCoordination(filePath);
        let recovered = false;
        const result = await tryUnindexedPatchPublication(
          filePath,
          undefined,
          async () => {
            throw new Error("An unfinished journal bypassed recovery");
          },
          async () => {
            expect(await readFile(filePath, "utf8")).toBe(source);
            expect(activeMutationLifecycle()).toBeDefined();
            recovered = true;
            return "regular path";
          },
        );
        expect(result).toBe(eligible ? "regular path" : undefined);
        expect(recovered).toBe(eligible);

        await withLanceMutationLifecycle(async () => {
          expect(await readFile(filePath, "utf8")).toBe(source);
          await expect(stat(created)).rejects.toMatchObject({ code: "ENOENT" });
          if (sourceMode !== null)
            expect((await stat(filePath)).mode & 0o777).toBe(sourceMode);
          expect(await markers.readRefreshState(transaction)).toMatchObject({
            indexRefresh: false,
            inFlight: false,
            journal: "sqlite-v1",
          });
          expect(await observeMutationIndex(workspace)).toMatchObject({
            pending: false,
          });
        });
        expect(scheduled).toHaveLength(0);
      },
    );
  },
);

test("an atomic unindexed patch does not bypass an older writer or replay an entered operation", async () => {
  await withPublicationFixture(async ({ checkout, transaction, scheduled }) => {
    const filePath = path.join(checkout, "atomic.ts");
    await writeFile(filePath, "export const value = 1;\n");
    const eligible =
      canUseTemporaryMutationCoordination(checkout) &&
      canUseTemporaryMutationCoordination(filePath);

    const operation = async () => {
      throw new Error("The opportunistic operation entered unexpectedly");
    };
    const fallback = async () => {
      throw new Error("The fallback entered unexpectedly");
    };
    const guard = await acquireLegacyFileGuard(
      lockPathIdentity(transaction),
      {},
    );
    try {
      expect(
        await tryUnindexedPatchPublication(
          filePath,
          undefined,
          operation,
          fallback,
        ),
      ).toBeUndefined();
    } finally {
      guard.release();
    }

    const createdAt = Date.now();
    const sourceRecord = JSON.stringify({
      createdAt,
      epoch: 1,
      expiresAt: createdAt + 60_000,
      ownerId: "legacy-account",
      pid: process.pid,
      token: "legacy-token",
    });
    const fileRecord = await mutationLockPath(filePath);
    const checkoutRecord = await mutationLockPath(transaction);
    try {
      // Neither record has a live SQLite holder. The lease itself still owns
      // the scope until it expires, so a try-only operation must not enter.
      await writeFile(fileRecord, sourceRecord, { flag: "wx" });
      await writeFile(checkoutRecord, sourceRecord, { flag: "wx" });
      await expect(
        withFencedFileLock(filePath, operation, { tryOnly: true }),
      ).rejects.toMatchObject({ code: "lock_busy" });
      expect(
        await tryUnindexedPatchPublication(
          filePath,
          undefined,
          operation,
          fallback,
        ),
      ).toBeUndefined();
      expect(await readFile(fileRecord, "utf8")).toBe(sourceRecord);
      expect(await readFile(checkoutRecord, "utf8")).toBe(sourceRecord);
    } finally {
      await rm(fileRecord, { force: true });
      await rm(checkoutRecord, { force: true });
    }

    if (!eligible) {
      expect(
        await tryUnindexedPatchPublication(
          filePath,
          undefined,
          operation,
          fallback,
        ),
      ).toBeUndefined();
      expect(scheduled).toHaveLength(0);
      return;
    }

    const enteredError = Object.assign(new Error("Publication failed"), {
      code: "lock_busy",
    });
    await expect(
      tryUnindexedPatchPublication(
        filePath,
        undefined,
        async (fence) => {
          await fence();
          throw enteredError;
        },
        fallback,
      ),
    ).rejects.toBe(enteredError);

    expect(
      await tryUnindexedPatchPublication(
        filePath,
        undefined,
        async (fence) => {
          await fence();
          return undefined;
        },
        async () => "regular path",
      ),
    ).toBe("regular path");
    expect(scheduled).toHaveLength(0);
  });
});

test("index observers stay scoped to their asynchronous workspace operations", async () => {
  await withPublicationFixture(async ({ alternate, workspace }) => {
    const entered = Promise.withResolvers<void>();
    const secondObserved = Promise.withResolvers<void>();
    const first = withMutationIndexObserver(
      async (selected) => {
        expect(selected).toBe(workspace);
        return { pending: false, generationId: "first" };
      },
      async () => {
        entered.resolve();
        await secondObserved.promise;
        return observeMutationIndex(workspace);
      },
    );
    try {
      await entered.promise;
      await withMutationIndexObserver(
        async (selected) => {
          expect(selected).toBe(alternate);
          return { pending: true, epoch: "second" };
        },
        async () => {
          expect(await observeMutationIndex(alternate)).toEqual({
            pending: true,
            epoch: "second",
          });
          secondObserved.resolve();
          expect(await first).toEqual({
            pending: false,
            generationId: "first",
          });
        },
      );
      expect(await observeMutationIndex(workspace)).toEqual({ pending: false });
    } finally {
      secondObserved.resolve();
      await first;
    }
  });
});

test("refresh cancels Git commands during the initial workspace probe", async () => {
  await withPublicationFixture(async ({ workspace }) => {
    const store = await LanceIntelligenceStore.open(workspace.storageDomain);
    const controller = new AbortController();
    const abort = new Error("Cancel the workspace probe");
    const discover = git.discoverGitWorkspace;
    const probe = spyOn(git, "discoverGitWorkspace").mockImplementationOnce(
      async (directory) => {
        controller.abort(abort);
        return discover(directory);
      },
    );
    try {
      await expect(
        freshness.refreshMutationIntelligence({
          signal: controller.signal,
          store,
          workspace,
        }),
      ).rejects.toBe(abort);
    } finally {
      probe.mockRestore();
      await store.shutdownCoordinator();
    }
  });
});

test("a scheduled refresh retries drift and publishes adapter-only sources", async () => {
  await withPublicationFixture(
    async ({ checkout, transaction, workspace, scheduled }) => {
      await writeFile(
        path.join(checkout, "source.ts"),
        "export const state = 1;\n",
      );
      await writeFile(
        path.join(checkout, "view.vue"),
        "<script>export const state = 1;</script>\n",
      );
      const initial = publication(workspace, "initial");
      await withDeferredIndexPublication(workspace, (finalize) =>
        publishFixture(finalize, initial),
      );
      const clean = await markers.readRefreshState(transaction);
      if (clean?.kind !== "clean")
        throw new Error("Missing initial generation");
      const pending = await markers.markRefreshPending(
        transaction,
        ["source.ts"],
        clean.scope,
        clean.storageScope,
      );
      expect(await observeMutationIndex(workspace)).toMatchObject({
        pending: true,
      });
      const scheduledRefresh = scheduled.at(-1);
      if (!scheduledRefresh) throw new Error("Missing background job");
      expect(scheduledRefresh[1].epoch).toBe(pending.epoch);
      const overlay = spyOn(git, "gitDirtyOverlayId")
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(
          createIdentity("dirty-overlay", { changed: true }),
        );
      try {
        expect(await scheduledRefresh[2](pending)).toBe("retry");
        expect(await markers.readRefreshState(transaction)).toEqual(pending);
      } finally {
        overlay.mockRestore();
      }
      await scheduledRefresh[2](pending);

      const published = await markers.readRefreshState(transaction);
      expect(published).toMatchObject({ kind: "clean", scope: pending.scope });
      expect(published?.epoch).not.toBe(pending.epoch);
      expect(published?.publishedGenerationId).toBeString();
      expect(published?.publishedGenerationId).not.toBe(initial.generationId);
      const store = await LanceIntelligenceStore.open(workspace.storageDomain);
      try {
        const generation = await store.latestGeneration(workspace.workspaceId);
        if (!generation) throw new Error("Missing deferred generation");
        const [manifest] = await store.rows(
          "revision_manifests",
          `artifact_id = '${generation.manifestArtifactId}'`,
        );
        expect(
          JSON.parse(String(manifest?.payload_json)).entries,
        ).toContainEqual(expect.objectContaining({ path: "view.vue" }));
      } finally {
        await store.shutdownCoordinator();
      }
    },
  );
});

test("non-Git refresh rejects source bytes replaced and restored during parsing", async () => {
  await withPublicationFixture(async ({ checkout, transaction, workspace }) => {
    const source = path.join(checkout, "source.ts");
    const original = "export const state = 1;\n";
    await writeFile(source, original);
    const store = await LanceIntelligenceStore.open(workspace.storageDomain);
    try {
      await expect(
        withDeferredIndexPublication(workspace, (finalize) =>
          freshness.refreshMutationIntelligence({
            finalize,
            readSource: async (file) => {
              if (file !== source) return readFile(file, "utf8");
              await writeFile(file, "export const state = 2;\n");
              const transient = await readFile(file, "utf8");
              await writeFile(file, original);
              return transient;
            },
            store,
            workspace,
          }),
        ),
      ).rejects.toMatchObject(pendingError);
      expect(await readFile(source, "utf8")).toBe(original);
      expect(await store.latestGeneration(workspace.workspaceId)).toBeNull();
      expect(await markers.readRefreshState(transaction)).toMatchObject({
        kind: "pending",
        inFlight: false,
      });
    } finally {
      await store.shutdownCoordinator();
    }
  });
});

test("non-Git publication needs a refresh after losing its runtime marker", async () => {
  await withPublicationFixture(async ({ checkout, transaction, workspace }) => {
    const source = path.join(checkout, "source.ts");
    await writeFile(source, "export const state = 1;\n");
    expect(await observeMutationIndex(workspace)).toEqual({ pending: false });
    const build = () =>
      withDeferredIndexPublication(workspace, async (finalize) => {
        const store = await LanceIntelligenceStore.open(
          workspace.storageDomain,
        );
        try {
          return await freshness.refreshMutationIntelligence({
            finalize,
            store,
            workspace,
          });
        } finally {
          await store.shutdownCoordinator();
        }
      });
    const { generationId: first } = await build();
    if (!first) throw new Error("Initial generation did not publish");

    await rm(transaction + ".refresh.json");
    await writeFile(source, "export const state = 2;\n");
    expect(await observeMutationIndex(workspace)).toEqual({
      pending: true,
      generationId: first,
      requiresRefresh: true,
    });
    const read = mock(async () => "entered");
    await expect(withFreshMutationRead(workspace, read)).rejects.toMatchObject(
      pendingError,
    );
    expect(read).not.toHaveBeenCalled();

    const { generationId: rebuilt } = await build();
    if (!rebuilt) throw new Error("Refreshed generation did not publish");
    expect(rebuilt).not.toBe(first);
    expect(await withFreshMutationRead(workspace, async (id) => id)).toBe(
      rebuilt,
    );
  });
});
