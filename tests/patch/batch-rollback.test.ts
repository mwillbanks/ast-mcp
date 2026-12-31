import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { withConfig } from "../../src/config";
import { withMutationLifecycle } from "../../src/intelligence/mutation/lifecycle";
import * as coordinates from "../../src/intelligence/parser/coordinates.ts";
import { patchFiles, writeFilesSafely } from "../../src/patch/engine";
import { FILE_SNAPSHOT_MAX_BYTES } from "../../src/runtime/file-snapshot";
import { sha256 } from "../../src/runtime/hash";
import { withFileLock } from "../../src/runtime/locks";
import { hermeticConfig } from "../support/hermetic-config";
import { createMockTime } from "../support/mock-time";

async function configuredRoot(prefix: string): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  await mkdir(path.join(root, ".git"));
  await writeFile(
    path.join(root, "ast-mcp.toml"),
    [
      "version = 2",
      "[[paths]]",
      'id = "workspace"',
      'path = "."',
      'policies = { read = "allow", write = "allow", delete = "allow" }',
      "",
    ].join("\n"),
  );
  return root;
}

test("cancelled patch and write batches roll back completed commits and remain usable", async () => {
  for (const kind of ["patch", "write"] as const) {
    const root = await configuredRoot("ast-mcp-cancel-batch-");
    const first = path.join(root, "first.txt");
    const second = path.join(root, "second.txt");
    await writeFile(first, "before\n");
    await writeFile(second, "before\n");
    const controller = new AbortController();
    const cancellation = new Error("cancelled by client");
    let rolledBack = false;
    try {
      await expect(
        withConfig(hermeticConfig(root), () =>
          withMutationLifecycle(
            {
              begin: async () => {},
              committed: async () => {
                controller.abort(cancellation);
              },
              complete: async () => null,
              failed: async () => {},
              rolledBack: async () => {
                rolledBack = true;
              },
            },
            () =>
              kind === "patch"
                ? patchFiles(
                    Object.fromEntries(
                      [first, second].map((file) => [
                        file,
                        {
                          expectedSha256: sha256("before\n"),
                          ...(file === first
                            ? {
                                patchStrategy: "unified_diff" as const,
                                unifiedDiff: "@@ -1 +1 @@\n-before\n+after\n",
                              }
                            : {
                                patchStrategy: "aider_block" as const,
                                aiderBlocks: [
                                  { search: "before", replace: "after" },
                                ],
                              }),
                        },
                      ]),
                    ),
                    { signal: controller.signal },
                  )
                : writeFilesSafely(
                    Object.fromEntries(
                      [first, second].map((file) => [
                        file,
                        {
                          expectedSha256: sha256("before\n"),
                          content: "after\n",
                        },
                      ]),
                    ),
                    { signal: controller.signal },
                  ),
          ),
        ),
      ).rejects.toBe(cancellation);
      expect(rolledBack).toBeTrue();
      expect(await readFile(first, "utf8")).toBe("before\n");
      expect(await readFile(second, "utf8")).toBe("before\n");
      await withConfig(hermeticConfig(root), () =>
        writeFilesSafely({
          [first]: { expectedSha256: sha256("before\n"), content: "retry\n" },
        }),
      );
      expect(await readFile(first, "utf8")).toBe("retry\n");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }
});

test.skipIf(process.platform === "win32")(
  "authorized group-write changes preserve batch commit and rollback fencing",
  async () => {
    for (const kind of ["write", "patch", "receipt"] as const) {
      const root = await configuredRoot("ast-mcp-shared-mode-batch-");
      const first = path.join(root, "first.txt");
      const second = path.join(root, "second.txt");
      try {
        await writeFile(first, "before\n");
        await chmod(first, 0o644);
        await writeFile(second, "before\n");
        await withConfig(hermeticConfig(root), async () => {
          const expectedSha256 = sha256("before\n");
          const requests = {
            [first]: {
              aiderBlocks: [{ search: "before", replace: "after" }],
              chattr: { chmod: 0o664 },
              expectedSha256,
              patchStrategy: "aider_block" as const,
            },
            [second]: {
              aiderBlocks: [{ search: "before", replace: "after" }],
              expectedSha256,
              patchStrategy: "aider_block" as const,
            },
          };
          let receipts: Record<
            string,
            { expectedSha256: string; previewReceipt: string }
          > = {};
          if (kind === "receipt") {
            const preview = await patchFiles(
              Object.fromEntries(
                Object.entries(requests).map(([file, request]) => [
                  file,
                  { ...request, preview: true },
                ]),
              ),
            );
            const files = preview.files as Record<
              string,
              { previewReceipt: string }
            >;
            receipts = Object.fromEntries(
              [first, second].map((file) => [
                file,
                { expectedSha256, previewReceipt: files[file]!.previewReceipt },
              ]),
            );
          }
          const run = (signal?: AbortSignal) =>
            kind === "write"
              ? writeFilesSafely(
                  {
                    [first]: {
                      content: "after\n",
                      expectedSha256,
                      chattr: { chmod: 0o664 },
                    },
                    [second]: { content: "after\n", expectedSha256 },
                  },
                  { signal },
                )
              : patchFiles(kind === "receipt" ? receipts : requests, {
                  signal,
                });
          const controller = new AbortController();
          const cancellation = new Error("cancel after changing file mode");
          let restored = false;
          await expect(
            withMutationLifecycle(
              {
                begin: async () => {},
                committed: async () => {
                  expect((await stat(first)).mode & 0o777).toBe(0o664);
                  expect(await readFile(second, "utf8")).toBe("before\n");
                  controller.abort(cancellation);
                },
                complete: async () => null,
                failed: async () => {},
                rolledBack: async () => {
                  restored = true;
                },
              },
              () => run(controller.signal),
            ),
          ).rejects.toBe(cancellation);
          expect(restored).toBeTrue();
          expect((await stat(first)).mode & 0o777).toBe(0o644);
          expect(await readFile(first, "utf8")).toBe("before\n");
          expect(await readFile(second, "utf8")).toBe("before\n");

          await run();
          expect((await stat(first)).mode & 0o777).toBe(0o664);
          expect(await readFile(first, "utf8")).toBe("after\n");
          expect(await readFile(second, "utf8")).toBe("after\n");
        });
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    }
  },
);

test("file batch lock waits honor deadlines and cancellation", async () => {
  const time = createMockTime();
  const root = await configuredRoot("ast-mcp-batch-lock-wait-");
  const target = path.join(root, "target.txt");
  await writeFile(target, "before\n");
  let began = 0;
  let queuedRetry: Promise<void> | undefined;
  let retried = false;
  try {
    await withMutationLifecycle(
      {
        begin: async () => {
          began++;
        },
        committed: async () => {},
        complete: async () => null,
        failed: async () => {},
        rolledBack: async () => {},
      },
      () =>
        withFileLock(target, async (owner) => {
          // Advance only after the held acquisition queue checks its clock.
          let deadlineChecks = 0;
          const deadlineWaiting = Promise.withResolvers<void>();
          const deadlineAttempt = withConfig(hermeticConfig(root), () =>
            writeFilesSafely(
              {
                [target]: {
                  expectedSha256: sha256("before\n"),
                  content: "after\n",
                },
              },
              {
                deadline: 2,
                now: () => {
                  deadlineWaiting.resolve();
                  return ++deadlineChecks;
                },
              },
            ),
          );
          const deadlineResult = deadlineAttempt.then(
            () => {
              throw new Error("Held queue bypassed deadline");
            },
            (error) => error,
          );
          await deadlineWaiting.promise;
          await time.advanceBy(10);
          expect(await deadlineResult).toMatchObject({ code: "lock_deadline" });
          expect(deadlineChecks).toBe(2);
          const controller = new AbortController();
          let cancellationChecks = 0;
          const cancellationWaiting = Promise.withResolvers<void>();
          const cancellationAttempt = withConfig(hermeticConfig(root), () =>
            patchFiles(
              {
                [target]: {
                  expectedSha256: sha256("before\n"),
                  patchStrategy: "aider_block",
                  aiderBlocks: [{ search: "before", replace: "after" }],
                },
              },
              {
                signal: controller.signal,
                now: () => {
                  cancellationWaiting.resolve();
                  if (++cancellationChecks === 2) controller.abort();
                  return time.now();
                },
              },
            ),
          );
          const cancellationResult = cancellationAttempt.then(
            () => {
              throw new Error("Held queue bypassed cancellation");
            },
            (error) => error,
          );
          await cancellationWaiting.promise;
          await time.advanceBy(10);
          expect(await cancellationResult).toMatchObject({
            code: "lock_aborted",
          });
          expect(cancellationChecks).toBe(2);
          expect(began).toBe(0);
          await owner.fence();
          let observeWait!: () => void;
          const observedWait = new Promise<void>((resolve) => {
            observeWait = resolve;
          });
          let retryChecks = 0;
          queuedRetry = withFileLock(
            target,
            async (lease) => {
              retried = true;
              await lease.fence();
            },
            {
              deadline: time.now() + 2000,
              now: () => {
                if (++retryChecks === 1) observeWait();
                return time.now();
              },
            },
          );
          await Promise.race([
            observedWait,
            queuedRetry.then(() => {
              throw new Error("Contender bypassed the held queue");
            }),
          ]);
          expect(retried).toBeFalse();
          await owner.fence();
        }),
    );
    await time.advanceBy(10);
    await queuedRetry;
    expect(retried).toBeTrue();
    expect(await readFile(target, "utf8")).toBe("before\n");
    await withConfig(hermeticConfig(root), () =>
      writeFilesSafely({
        [target]: { expectedSha256: sha256("before\n"), content: "retry\n" },
      }),
    );
    expect(await readFile(target, "utf8")).toBe("retry\n");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("rollback verifies an appended candidate beyond the source input limit", async () => {
  const root = await configuredRoot("ast-mcp-growth-rollback-");
  const file = path.join(root, "limit.txt");
  const original = ("x".repeat(1023) + "\n").repeat(
    FILE_SNAPSHOT_MAX_BYTES / 1024,
  );
  const expectedSha256 = sha256(original);
  const controller = new AbortController();
  const reason = new Error("cancel after oversized candidate");
  let committedSize = 0;
  try {
    await writeFile(file, original);
    await expect(
      withConfig(hermeticConfig(root), () =>
        withMutationLifecycle(
          {
            begin: async () => {},
            committed: async () => {
              committedSize = (await stat(file)).size;
              controller.abort(reason);
            },
            complete: async () => null,
            failed: async () => {},
            rolledBack: async () => {},
          },
          () =>
            patchFiles(
              {
                [file]: {
                  expectedSha256,
                  patchStrategy: "aider_block",
                  aiderBlocks: [{ search: "", replace: "!" }],
                },
              },
              { signal: controller.signal },
            ),
        ),
      ),
    ).rejects.toBe(reason);
    expect(committedSize).toBe(FILE_SNAPSHOT_MAX_BYTES + 1);
    expect(sha256(await readFile(file))).toBe(expectedSha256);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("patch preflight does not rehash the captured source or candidate for syntax inspection", async () => {
  const root = await configuredRoot("ast-mcp-preflight-digest-");
  const file = path.join(root, "value.ts");
  const original = "const number = 1;\n";
  const candidate = "const number = 2;\n";
  await writeFile(file, original);
  const expectedSha256 = sha256(original);
  const hash = spyOn(coordinates, "sha256");
  try {
    await withConfig(hermeticConfig(root), () =>
      patchFiles({
        [file]: {
          expectedSha256,
          patchStrategy: "aider_block",
          aiderBlocks: [{ search: "1", replace: "2" }],
        },
      }),
    );
    expect(await readFile(file, "utf8")).toBe(candidate);
    expect(
      hash.mock.calls.filter(
        ([value]) => value === original || value === candidate,
      ),
    ).toHaveLength(0);
  } finally {
    hash.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a corrupted staged candidate and restores earlier commits from private originals", async () => {
  const root = await configuredRoot("ast-mcp-staged-recovery-");
  const targets = ["one", "two"].map((name) => path.join(root, name + ".txt"));
  const originals = ["before-one", "before-two"];
  await Promise.all(
    targets.map((file, index) => writeFile(file, originals[index]!)),
  );
  const link = fs.link;
  const blobs: string[] = [];
  const spy = spyOn(fs, "link").mockImplementation(async (from, to) => {
    await link(from, to);
    if (String(to).endsWith(".blob")) blobs.push(String(to));
  });
  let commits = 0;
  try {
    await expect(
      withConfig(hermeticConfig(root), () =>
        withMutationLifecycle(
          {
            begin: async () => {
              const candidate = blobs.find(
                (file) => path.basename(file) === sha256("after-two") + ".blob",
              );
              expect(candidate).toBeDefined();
              if (process.platform !== "win32")
                expect((await stat(candidate!)).mode & 0o777).toBe(0o600);
              await writeFile(candidate!, "tamper-xx");
            },
            committed: async () => {
              commits++;
            },
            complete: async () => null,
            failed: async () => {},
            rolledBack: async () => {},
          },
          () =>
            patchFiles(
              Object.fromEntries(
                targets.map((file, index) => [
                  file,
                  {
                    patchStrategy: "aider_block",
                    expectedSha256: sha256(originals[index]!),
                    aiderBlocks: [{ search: "before", replace: "after" }],
                  },
                ]),
              ),
            ),
        ),
      ),
    ).rejects.toMatchObject({ code: "mutation_recovery_material_mismatch" });
    expect(commits).toBe(1);
    expect(
      await Promise.all(
        targets.map((file) => readFile(file, "utf8").then(sha256)),
      ),
    ).toEqual(originals.map(sha256));
    expect(blobs).toHaveLength(4);
    for (const blob of blobs)
      await expect(stat(blob)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    spy.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test("captures the target once before journaling and rejects same-content path replacement", async () => {
  const root = await configuredRoot("ast-mcp-capture-");
  const target = path.join(root, "target.txt"),
    replacement = path.join(root, "replacement.txt");
  await writeFile(target, "before");
  await writeFile(replacement, "before");
  const open = fs.open;
  let captures = 0,
    beforeBegin = 0;
  const spy = spyOn(fs, "open").mockImplementation((async (
    ...args: Parameters<typeof open>
  ) => {
    if (args[0] === target) captures++;
    return open(...args);
  }) as typeof open);
  try {
    const operation = withConfig(hermeticConfig(root), () =>
      withMutationLifecycle(
        {
          begin: async () => {
            beforeBegin = captures;
            await fs.rename(replacement, target);
          },
          committed: async () => {},
          complete: async () => null,
          failed: async () => {},
          rolledBack: async () => {},
        },
        () =>
          patchFiles({
            [target]: {
              patchStrategy: "aider_block",
              expectedSha256: sha256("before"),
              aiderBlocks: [{ search: "before", replace: "after" }],
            },
          }),
      ),
    );
    await expect(operation).rejects.toMatchObject({
      code: "stale_or_missing_hash",
    });
    expect(beforeBegin).toBe(1);
    expect(await readFile(target, "utf8")).toBe("before");
  } finally {
    spy.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test("batch preflight cleans preview receipts when a later entry fails", async () => {
  const root = await configuredRoot("ast-mcp-preview-cleanup-");
  const first = path.join(root, "first.txt");
  const second = path.join(root, "second.txt");
  await writeFile(first, "first\n");
  await writeFile(second, "second\n");
  try {
    await expect(
      withConfig(hermeticConfig(root), () =>
        patchFiles({
          [first]: {
            aiderBlocks: [{ replace: "preview", search: "first" }],
            expectedSha256: sha256("first\n"),
            patchStrategy: "aider_block",
            preview: true,
          },
          [second]: {
            aiderBlocks: [{ replace: "changed", search: "second" }],
            expectedSha256: "0".repeat(64),
            patchStrategy: "aider_block",
          },
        }),
      ),
    ).rejects.toThrow("Stale file context");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("write results are finalized before restrictive metadata is committed", async () => {
  const root = await configuredRoot("ast-mcp-write-finalized-");
  const target = path.join(root, "private.txt");
  try {
    const result = await withConfig(hermeticConfig(root), () =>
      writeFilesSafely({
        [target]: { chattr: { chmod: 0 }, content: "private\n" },
      }),
    );
    expect((result.files as Record<string, unknown>)[target]).toMatchObject({
      sha256: sha256("private\n"),
    });
    if (process.platform !== "win32") {
      expect((result.files as Record<string, unknown>)[target]).toMatchObject({
        chattr: { chmod: 0 },
      });
      expect((await stat(target)).mode & 0o777).toBe(0);
    }
  } finally {
    await chmod(target, 0o600).catch(() => undefined);
    await rm(root, { force: true, recursive: true });
  }
});

test("file batches preserve cancellation reasons before lock acquisition", async () => {
  const root = await configuredRoot("ast-mcp-batch-before-lock-");
  const target = path.join(root, "target.txt");
  await writeFile(target, "before\n");
  try {
    for (const kind of ["patch", "write"] as const) {
      const reason = new Error("cancelled before acquisition");
      const signal = AbortSignal.abort(reason);
      await expect(
        withConfig(hermeticConfig(root), () =>
          kind === "patch"
            ? patchFiles(
                {
                  [target]: {
                    expectedSha256: sha256("before\n"),
                    patchStrategy: "aider_block",
                    aiderBlocks: [{ search: "before", replace: "after" }],
                  },
                },
                { signal },
              )
            : writeFilesSafely(
                {
                  [target]: {
                    expectedSha256: sha256("before\n"),
                    content: "after\n",
                  },
                },
                { signal },
              ),
        ),
      ).rejects.toBe(reason);
      expect(await readFile(target, "utf8")).toBe("before\n");
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
