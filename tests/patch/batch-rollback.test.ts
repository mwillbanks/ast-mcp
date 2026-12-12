import { expect, test } from "bun:test";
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
import { patchFiles, writeFilesSafely } from "../../src/patch/engine";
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
      "[formatting]",
      "enabled = false",
      'fallback = "preserve"',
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
                          patchStrategy: "aider_block" as const,
                          aiderBlocks: [{ search: "before", replace: "after" }],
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

test("patch and write batches roll back earlier commits after a commit-time source change", async () => {
  const root = await configuredRoot("ast-mcp-batch-rollback-");
  const first = path.join(root, "first.txt");
  const blocked = path.join(root, "blocked");
  const second = path.join(blocked, "second.deny");
  const created = path.join(root, "created.txt");
  await mkdir(blocked);
  await writeFile(first, "first-before\n");
  await writeFile(second, "second-before\n");
  const firstMode = (await stat(first)).mode & 0o777;
  const formatter = path.join(root, "formatter.mjs");
  await writeFile(
    formatter,
    'let input = ""; for await (const chunk of process.stdin) input += chunk; await Bun.write(process.argv[2], input); process.stdout.write(input);',
  );
  await writeFile(
    path.join(root, "ast-mcp.toml"),
    [
      "version = 2",
      "[formatting]",
      "enabled = true",
      'fallback = "preserve"',
      "[[formatting.formatters]]",
      'id = "change-source-after-lock"',
      "enabled = true",
      'extensions = [".deny"]',
      `command = ${JSON.stringify(process.execPath)}`,
      `args = ${JSON.stringify([formatter, "{source_file}"])}`,
      'mode = "stdout"',
      "[[paths]]",
      'id = "workspace"',
      'path = "."',
      'policies = { read = "allow", write = "allow", delete = "allow" }',
      "",
    ].join("\n"),
  );
  try {
    await expect(
      withConfig(hermeticConfig(root), () =>
        patchFiles({
          [first]: {
            aiderBlocks: [{ replace: "first-after", search: "first-before" }],
            expectedSha256: sha256("first-before\n"),
            patchStrategy: "aider_block",
          },
          [second]: {
            aiderBlocks: [{ replace: "second-after", search: "second-before" }],
            expectedSha256: sha256("second-before\n"),
            patchStrategy: "aider_block",
          },
        }),
      ),
    ).rejects.toThrow("Stale file context");
    expect(await readFile(first, "utf8")).toBe("first-before\n");
    expect((await stat(first)).mode & 0o777).toBe(firstMode);

    await writeFile(second, "second-before\n");
    await expect(
      withConfig(hermeticConfig(root), () =>
        writeFilesSafely({
          [created]: { content: "created\n" },
          [second]: {
            content: "second-written\n",
            expectedSha256: sha256("second-before\n"),
          },
        }),
      ),
    ).rejects.toThrow("Stale file context");
    expect(
      await stat(created).then(
        () => true,
        () => false,
      ),
    ).toBeFalse();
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
