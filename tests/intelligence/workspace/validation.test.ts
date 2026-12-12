import { beforeEach, afterEach, expect, test } from "bun:test";

import { createMockTime, deferred } from "../../support/mock-time.ts";
beforeEach(() => {
  createMockTime();
});
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  discoverGitWorkspace,
  gitIndexFingerprint,
  gitDirtyOverlayId,
  runGitRaw,
  WorkspaceRegistry,
} from "../../../src/intelligence/workspace/index.ts";

const roots: string[] = [];
async function temporary() {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "ast-mcp-workspace-validation-"),
  );
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

test("registry rejects relative and file roots and detects checkout replacement", async () => {
  const root = await temporary();
  const registry = new WorkspaceRegistry();
  await expect(
    registry.open({ configurationGeneration: 1, directory: "." }),
  ).rejects.toMatchObject({ code: "workspace_mismatch" });
  const file = path.join(root, "file");
  await writeFile(file, "original");
  await expect(
    registry.open({ configurationGeneration: 1, directory: file }),
  ).rejects.toMatchObject({ code: "workspace_not_found" });
  const checkout = path.join(root, "checkout");
  await mkdir(checkout);
  const workspace = await registry.open({
    configurationGeneration: 1,
    directory: checkout,
  });
  await rename(checkout, path.join(root, "retained"));
  await writeFile(checkout, "replacement");
  await expect(registry.get(workspace.workspaceId)).rejects.toMatchObject({
    code: "workspace_not_found",
  });
  expect(registry.workspaceIds()).toEqual([workspace.selectionWorkspaceId!]);
});

test("Git operations reject cancellation and bounded output without returning truncated bytes", async () => {
  const root = await temporary();
  await expect(
    runGitRaw(root, ["--version"], AbortSignal.abort("cancelled")),
  ).rejects.toThrow("Git operation was aborted");
  await expect(
    runGitRaw(root, ["--version"], undefined, undefined, 1),
  ).rejects.toMatchObject({ code: "git_output_limit_exceeded" });
  expect((await runGitRaw(root, ["--version"])).code).toBe(0);
});

test.skipIf(process.platform === "win32")(
  "index and working identities track symbolic link targets",
  async () => {
    const root = await temporary();
    expect((await runGitRaw(root, ["init"])).code).toBe(0);
    const link = path.join(root, "intent-link");
    await symlink("first-target", link);
    await writeFile(path.join(root, "other-intent"), "pending bytes");
    expect(
      (
        await runGitRaw(root, [
          "add",
          "--intent-to-add",
          "intent-link",
          "other-intent",
        ])
      ).code,
    ).toBe(0);
    const git = await discoverGitWorkspace(root);
    const first = await gitIndexFingerprint(git);
    const workspace = await new WorkspaceRegistry().open({
      configurationGeneration: 1,
      directory: root,
    });
    const overlay = () =>
      gitDirtyOverlayId(
        git,
        workspace.repositoryId,
        workspace.selectedRevision.revisionId,
      );
    const working = await overlay();
    await rm(link);
    await symlink("second-target", link);
    expect(await gitIndexFingerprint(git)).not.toBe(first);
    expect(await overlay()).not.toBe(working);
  },
);

test("registry remembers current generation aliases returned by get and list", async () => {
  const root = await temporary();
  expect((await runGitRaw(root, ["init"])).code).toBe(0);
  const file = path.join(root, "source.ts");
  await writeFile(file, "export const value = 0;\n");
  const registry = new WorkspaceRegistry();
  const initial = await registry.open({
    configurationGeneration: 1,
    directory: root,
  });
  await writeFile(file, "export const value = 1;\n");
  const current = await registry.get(initial.selectionWorkspaceId!);
  expect(current.workspaceId).not.toBe(initial.workspaceId);
  await expect(
    registry.get(current.workspaceId, { configurationGeneration: 2 }),
  ).rejects.toMatchObject({ code: "workspace_mismatch" });
  expect(await registry.get(current.workspaceId)).toBe(current);
  expect(registry.openingDirectory(current.workspaceId)).toBe(root);
  expect(registry.openingDirectory(initial.workspaceId)).toBe(root);
  await expect(registry.get(initial.workspaceId)).rejects.toMatchObject({
    code: "workspace_mismatch",
  });
  await writeFile(file, "export const value = 2;\n");
  const [listed] = await registry.list();
  expect(listed!.workspaceId).not.toBe(current.workspaceId);
  expect(await registry.get(listed!.workspaceId)).toBe(listed!);
  expect(registry.openingDirectory(listed!.workspaceId)).toBe(root);
  await expect(registry.get(initial.workspaceId)).rejects.toMatchObject({
    code: "workspace_mismatch",
  });
  await expect(registry.get(current.workspaceId)).rejects.toMatchObject({
    code: "workspace_not_found",
  });
});

test.each([
  ["index", false],
  ["commit", false],
  ["index", true],
  ["commit", true],
] as const)(
  "status excludes a %s selection after Git metadata disappears with parent Git %s",
  async (kind, parentGit) => {
    const parent = await temporary();
    const checkout = path.join(parent, "checkout");
    const healthy = path.join(parent, "healthy");
    await Promise.all([mkdir(checkout), mkdir(healthy)]);
    if (parentGit) expect((await runGitRaw(parent, ["init"])).code).toBe(0);
    expect((await runGitRaw(healthy, ["init"])).code).toBe(0);
    expect((await runGitRaw(checkout, ["init"])).code).toBe(0);
    await writeFile(
      path.join(checkout, "source.ts"),
      "export const value = 1;\n",
    );
    expect((await runGitRaw(checkout, ["add", "source.ts"])).code).toBe(0);
    expect(
      (
        await runGitRaw(checkout, [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.com",
          "commit",
          "-m",
          "fixture",
        ])
      ).code,
    ).toBe(0);
    const registry = new WorkspaceRegistry();
    const stale = await registry.open({
      configurationGeneration: 1,
      directory: checkout,
      revision:
        kind === "index"
          ? { kind }
          : {
              kind,
              oid: new TextDecoder()
                .decode(
                  (await runGitRaw(checkout, ["rev-parse", "HEAD"])).stdout,
                )
                .trim(),
            },
    });
    const other = await registry.open({
      configurationGeneration: 1,
      directory: healthy,
    });
    await rename(
      path.join(checkout, ".git"),
      path.join(parent, "retained-git"),
    );
    await expect(
      registry.get(stale.selectionWorkspaceId!),
    ).rejects.toMatchObject({ code: "workspace_mismatch" });
    expect(
      (await registry.list()).map((workspace) => workspace.workspaceId),
    ).toEqual([other.workspaceId]);
    expect(
      (await registry.status()).workspaces.map(
        (workspace) => workspace.workspaceId,
      ),
    ).toEqual([other.workspaceId]);
    await expect(
      registry.status(stale.selectionWorkspaceId!),
    ).rejects.toMatchObject({ code: "workspace_mismatch" });
  },
);

test("queued revalidation retains the latest generation after an old alias fails", async () => {
  const root = await temporary();
  expect((await runGitRaw(root, ["init"])).code).toBe(0);
  const file = path.join(root, "source.ts");
  await writeFile(file, "export const value = 0;\n");
  const entered = [deferred<void>(), deferred<void>()];
  const release = [deferred<void>(), deferred<void>()];
  let revalidating = false;
  let calls = 0;
  const registry = new WorkspaceRegistry(async (target, options) => {
    if (revalidating && calls < 2) {
      const phase = calls++;
      entered[phase]!.resolve();
      await release[phase]!.promise;
    }
    return stat(target, options);
  });
  const initial = await registry.open({
    configurationGeneration: 1,
    directory: root,
  });
  revalidating = true;
  const first = registry.get(initial.selectionWorkspaceId!);
  await entered[0]!.promise;
  await writeFile(file, "export const value = 1;\n");
  const oldAlias = registry.get(initial.workspaceId).then(
    () => undefined,
    (error: unknown) => error,
  );
  release[0]!.resolve();
  const intermediate = await first;
  await entered[1]!.promise;
  expect(registry.openingDirectory(intermediate.workspaceId)).toBe(root);
  await writeFile(file, "export const value = 2;\n");
  release[1]!.resolve();
  expect(await oldAlias).toMatchObject({ code: "workspace_mismatch" });
  const current = await registry.get(initial.selectionWorkspaceId!);
  expect(current.workspaceId).not.toBe(intermediate.workspaceId);
  expect(await registry.get(current.workspaceId)).toBe(current);
  expect(registry.openingDirectory(intermediate.workspaceId)).toBeUndefined();
});

test("a late revalidation cannot overwrite a reopened selection", async () => {
  const root = await temporary();
  expect((await runGitRaw(root, ["init"])).code).toBe(0);
  const file = path.join(root, "source.ts");
  await writeFile(file, "export const value = 0;\n");
  const entered = deferred<void>();
  const release = deferred<void>();
  let pause = false;
  const registry = new WorkspaceRegistry(async (target, options) => {
    if (pause) {
      pause = false;
      entered.resolve();
      await release.promise;
    }
    return stat(target, options);
  });
  const initial = await registry.open({
    configurationGeneration: 1,
    directory: root,
  });
  pause = true;
  const pending = registry.get(initial.selectionWorkspaceId!);
  await entered.promise;
  await writeFile(file, "export const value = 1;\n");
  const reopened = await registry.open({
    configurationGeneration: 1,
    directory: root,
  });
  expect(reopened.selectionWorkspaceId).toBe(initial.selectionWorkspaceId);
  await writeFile(file, "export const value = 2;\n");
  release.resolve();
  const late = await pending;
  expect(late.workspaceId).not.toBe(reopened.workspaceId);
  expect(registry.openingDirectory(reopened.workspaceId)).toBe(root);
  expect(registry.openingDirectory(late.workspaceId)).toBeUndefined();
  const current = await registry.get(reopened.selectionWorkspaceId!);
  expect(current.workspaceId).toBe(late.workspaceId);
  expect(await registry.get(current.workspaceId)).toBe(current);
});
test("registry evicts least-recently-used workspaces beyond the cap", async () => {
  const root = await temporary();
  const registry = new WorkspaceRegistry();
  const opened: string[] = [];
  for (let index = 0; index < 128; index++) {
    const directory = path.join(root, String(index));
    await mkdir(directory);
    const workspace = await registry.open({
      configurationGeneration: 1,
      directory,
    });
    opened.push(workspace.selectionWorkspaceId!);
  }
  expect(registry.workspaceIds()).toHaveLength(128);
  // Touching the first entry makes it most-recently-used, so the next open
  // evicts the second entry instead.
  await registry.get(opened[0]!);
  for (let index = 128; index < 130; index++) {
    const directory = path.join(root, String(index));
    await mkdir(directory);
    const workspace = await registry.open({
      configurationGeneration: 1,
      directory,
    });
    opened.push(workspace.selectionWorkspaceId!);
  }
  expect(registry.workspaceIds()).toHaveLength(128);
  expect(registry.workspaceIds()).toContain(opened[0]);
  expect(registry.workspaceIds()).not.toContain(opened[1]);
  expect(registry.workspaceIds()).not.toContain(opened[2]);
  expect(registry.workspaceIds()).toContain(opened[129]);
  await expect(registry.get(opened[129]!)).resolves.toMatchObject({
    workspaceId: expect.any(String),
  });
  await expect(registry.get(opened[0]!)).resolves.toMatchObject({
    workspaceId: expect.any(String),
  });
  await expect(registry.get(opened[1]!)).rejects.toMatchObject({
    code: "workspace_not_found",
  });
}, 60_000);
