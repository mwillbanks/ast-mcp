import { beforeEach, afterEach, expect, test } from "bun:test";

import { createMockTime, deferred } from "../../support/mock-time.ts";
beforeEach(() => {
  createMockTime();
});
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  clearConfigCache,
  resolveConfig,
  withConfig,
} from "../../../src/config/index.ts";
import { ConfigRegistry } from "../../../src/config/registry.ts";
import {
  currentWorkspace,
  discoverGitWorkspace,
  resolveStorageDomain,
  WorkspaceRegistry,
  withWorkspaceContext,
} from "../../../src/intelligence/workspace/index.ts";
import registerWorkspaceTools from "../../../src/intelligence/workspace/tools.ts";
import {
  intelligenceRoot,
  resolveWritablePath,
  rootForPath,
} from "../../../src/runtime/paths.ts";
import type { ConfiguredExecution } from "../../../src/tools/configured.ts";
import { hermeticConfig } from "../../support/hermetic-config.ts";

const created: string[] = [];

async function temporary(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  created.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    created.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

test("storage placement keeps global, checkout, and repository anchors separate", async () => {
  const root = await temporary("ast-mcp-workspace-storage-");
  const home = path.join(root, "home");
  const repository = path.join(root, "group", "repository");
  await mkdir(repository, { recursive: true });

  const checkout = path.join(root, "worktree");
  const config = path.join(root, "user-config");
  const global = resolveStorageDomain(
    repository,
    { kind: "global" },
    { env: { XDG_CONFIG_HOME: config }, home, platform: "darwin" },
    checkout,
  );
  const windowsGlobal = resolveStorageDomain(
    repository,
    { kind: "global" },
    { env: { APPDATA: config }, home, platform: "win32" },
    checkout,
  );
  const local = resolveStorageDomain(
    repository,
    { kind: "local" },
    { env: {}, home },
    checkout,
  );
  const parent = resolveStorageDomain(
    repository,
    { kind: "parent", levels: 1 },
    { env: {}, home },
    checkout,
  );
  const explicitPath = path.join(root, "explicit");
  const explicit = resolveStorageDomain(
    repository,
    { kind: "explicit", path: explicitPath },
    { env: {}, home },
  );

  expect(global.storagePath).toBe(path.join(config, "ast-mcp", "intelligence"));
  expect(windowsGlobal).toEqual(global);
  expect(local.storagePath).toBe(
    path.join(checkout, ".ast-mcp", "intelligence"),
  );
  expect(parent.storagePath).toBe(
    path.join(root, "group", ".ast-mcp", "intelligence"),
  );
  expect(explicit.storagePath).toBe(explicitPath);
});

test("registry rejects ambiguous and mismatched root selection", async () => {
  const root = await temporary("ast-mcp-workspace-roots-");
  const first = path.join(root, "first");
  const second = path.join(root, "second");
  await Promise.all([
    mkdir(first, { recursive: true }),
    mkdir(second, { recursive: true }),
  ]);
  const registry = new WorkspaceRegistry();

  expect(await registry.selectDirectory([], [])).toBeUndefined();
  expect(await registry.selectDirectory([first], ["same.ts"])).toBe(
    await realpath(first),
  );
  expect(
    await registry.selectDirectory(
      [root, first],
      [path.join(first, "same.ts")],
    ),
  ).toBe(await realpath(first));
  const missingRoot = path.join(root, "missing");
  expect(await registry.selectDirectory([missingRoot], [])).toBe(missingRoot);
  expect((await discoverGitWorkspace(missingRoot)).isGit).toBe(false);
  await expect(
    registry.selectDirectory([first, second], ["same.ts"]),
  ).rejects.toMatchObject({
    code: "workspace_ambiguous",
  });
  await expect(
    registry.selectDirectory(
      [first, second],
      [path.join(first, "same.ts"), path.join(second, "same.ts")],
    ),
  ).rejects.toMatchObject({ code: "workspace_ambiguous" });
  await expect(
    registry.selectDirectory([first, second], [path.join(root, "other.ts")]),
  ).rejects.toMatchObject({ code: "workspace_mismatch" });

  await expect(
    registry.open({
      configurationGeneration: 1,
      directory: path.join(root, "missing-workspace"),
    }),
  ).rejects.toMatchObject({ code: "workspace_not_found" });

  const workspace = await registry.open({
    configurationGeneration: 1,
    directory: first,
  });
  await expect(
    registry.validateRequestPaths(workspace, [path.join(first, "same.ts")]),
  ).resolves.toBeUndefined();
  await expect(
    registry.validateRequestPaths(workspace, [path.join(second, "same.ts")]),
  ).rejects.toMatchObject({ code: "workspace_mismatch" });
  const relativeOutside = path.join("..", "second", "same.ts");
  await expect(
    registry.validateRequestPaths(workspace, [relativeOutside]),
  ).rejects.toMatchObject({ code: "workspace_mismatch" });
  await expect(
    registry.validateRequestPaths(workspace, [relativeOutside], true),
  ).resolves.toBeUndefined();
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await symlink(second, path.join(first, "outside"), linkType);
  await expect(
    registry.validateRequestPaths(workspace, [path.join("outside", "same.ts")]),
  ).rejects.toMatchObject({ code: "workspace_mismatch" });
  expect(registry.request(undefined)).toEqual({});
  expect(
    registry.request({
      revision: { kind: "working" },
      workspaceId: workspace.workspaceId,
    }),
  ).toEqual({
    revision: { kind: "working" },
    workspaceId: workspace.workspaceId,
  });
  expect(registry.workspaceIds()).toEqual([workspace.selectionWorkspaceId!]);
  expect((await registry.status()).workspaces).toHaveLength(1);
  await expect(
    registry.get("workspace:v1:".concat("0".repeat(64))),
  ).rejects.toThrow("Unknown workspaceId");
});

test("workspace tool handlers return structured success and failure results", async () => {
  const root = await temporary("ast-mcp-workspace-tools-");
  const registry = new WorkspaceRegistry();
  const workspace = await registry.open({
    configurationGeneration: 1,
    directory: root,
  });
  type Handler = (
    input: Record<string, unknown>,
    context: unknown,
  ) => Promise<{ isError?: boolean }>;
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool: (name: string, _definition: unknown, handler: Handler) =>
      handlers.set(name, handler),
  } as unknown as import("@modelcontextprotocol/server").McpServer;
  const execute = Object.assign(
    async <T>(_args: unknown, operation: () => Promise<T>): Promise<T> =>
      operation(),
    {
      openWorkspace: async () => workspace,
      workspaceStatus: async () => registry.status(workspace.workspaceId),
    },
  ) as ConfiguredExecution;
  registerWorkspaceTools(server, execute);
  expect(
    (await handlers.get("workspace_open")?.({ directory: root }, {}))?.isError,
  ).not.toBe(true);
  expect(
    (
      await handlers.get("workspace_status")?.(
        { workspaceId: workspace.workspaceId },
        {},
      )
    )?.isError,
  ).not.toBe(true);

  const unavailable = new Map<string, Handler>();
  registerWorkspaceTools(
    {
      registerTool: (name: string, _definition: unknown, handler: Handler) =>
        unavailable.set(name, handler),
    } as unknown as import("@modelcontextprotocol/server").McpServer,
    (async <T>(_args: unknown, operation: () => Promise<T>): Promise<T> =>
      operation()) as ConfiguredExecution,
  );
  expect(
    (await unavailable.get("workspace_open")?.({ directory: root }, {}))
      ?.isError,
  ).toBe(true);
  expect((await unavailable.get("workspace_status")?.({}, {}))?.isError).toBe(
    true,
  );
});

test("workspace context is async-local and never changes process routing state", async () => {
  const root = await temporary("ast-mcp-workspace-context-");
  const first = path.join(root, "first");
  const second = path.join(root, "second");
  await Promise.all([
    mkdir(first, { recursive: true }),
    mkdir(second, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(path.join(first, "same.txt"), "first"),
    writeFile(path.join(second, "same.txt"), "second"),
  ]);
  const registry = new WorkspaceRegistry();
  const [firstWorkspace, secondWorkspace] = await Promise.all([
    registry.open({ configurationGeneration: 1, directory: first }),
    registry.open({ configurationGeneration: 1, directory: second }),
  ]);
  const beforeCwd = process.cwd();
  const beforePwd = process.env.PWD;

  const firstEntered = deferred<void>();
  const secondEntered = deferred<void>();
  const [firstPath, secondPath] = await Promise.all([
    withConfig(hermeticConfig(first), () =>
      withWorkspaceContext(firstWorkspace, async () => {
        firstEntered.resolve();
        await secondEntered.promise;
        expect(await intelligenceRoot(["same.txt"])).toBe(
          firstWorkspace.checkoutRoot,
        );
        expect(currentWorkspace()?.workspaceId).toBe(
          firstWorkspace.workspaceId,
        );
        return resolveWritablePath("same.txt", "read");
      }),
    ),
    withConfig(hermeticConfig(second), () =>
      withWorkspaceContext(secondWorkspace, async () => {
        await firstEntered.promise;
        secondEntered.resolve();
        expect(currentWorkspace()?.workspaceId).toBe(
          secondWorkspace.workspaceId,
        );
        return resolveWritablePath("same.txt", "read");
      }),
    ),
  ]);

  expect(firstPath).toBe(path.join(await realpath(first), "same.txt"));
  expect(secondPath).toBe(path.join(await realpath(second), "same.txt"));
  expect(process.cwd()).toBe(beforeCwd);
  expect(process.env.PWD).toBe(beforePwd);
  await withConfig(hermeticConfig(first, { AST_MCP_ALLOW_ANY_PATH: "1" }), () =>
    withWorkspaceContext(firstWorkspace, async () => {
      await expect(
        intelligenceRoot([path.join(second, "same.txt")]),
      ).rejects.toMatchObject({
        code: "workspace_mismatch",
      });
      await expect(
        rootForPath(path.join(second, "same.txt")),
      ).rejects.toMatchObject({
        code: "workspace_mismatch",
      });
      await expect(
        resolveWritablePath(path.join(second, "same.txt"), "read"),
      ).rejects.toThrow("outside configured file-operation roots");
    }),
  );
  await withConfig(
    hermeticConfig(first, { AST_MCP_ALLOW_ANY_PATH: "1" }),
    async () => {
      const unrestricted = path.join(
        path.parse(first).root,
        "ast-mcp-unrestricted",
        "same.txt",
      );
      expect(await rootForPath(unrestricted)).toBe(path.dirname(unrestricted));
    },
  );
});

test("configuration cache identity excludes derived workspace, revision, and storage coordinates", async () => {
  const root = await temporary("ast-mcp-workspace-config-key-");
  const registry = new ConfigRegistry(1, 60_000, 8);
  try {
    const base = hermeticConfig(root);
    const first = await registry.snapshot({
      ...base,
      revisionId: "revision:v1:".concat("1".repeat(64)),
      storageDomainId: "storage-domain:v1:".concat("2".repeat(64)),
      workspaceId: "workspace:v1:".concat("3".repeat(64)),
    });
    const second = await registry.snapshot({
      ...base,
      revisionId: "revision:v1:".concat("4".repeat(64)),
      storageDomainId: "storage-domain:v1:".concat("5".repeat(64)),
      workspaceId: "workspace:v1:".concat("6".repeat(64)),
    });
    expect(first.key).toBe(second.key);
    expect(first).toBe(second);
    clearConfigCache();
    const firstResolved = await resolveConfig({
      ...base,
      revisionId: "revision:v1:".concat("1".repeat(64)),
      storageDomainId: "storage-domain:v1:".concat("2".repeat(64)),
      workspaceId: "workspace:v1:".concat("3".repeat(64)),
    });
    const secondResolved = await resolveConfig({
      ...base,
      revisionId: "revision:v1:".concat("4".repeat(64)),
      storageDomainId: "storage-domain:v1:".concat("5".repeat(64)),
      workspaceId: "workspace:v1:".concat("6".repeat(64)),
    });
    expect(firstResolved).toBe(secondResolved);
  } finally {
    registry.close();
  }
});

test.each(["dev", "ino"] as const)(
  "cached handles preserve all 64 bits of checkout %s",
  async (coordinate) => {
    const root = await temporary("ast-mcp-workspace-identity-precision-");
    const original = 1n << 53n;
    let identity = original;
    expect(Number(original)).toBe(Number(original + 1n));
    const registry = new WorkspaceRegistry(async (target, options) => {
      const metadata = await stat(target, options);
      metadata[coordinate] = identity;
      return metadata;
    });
    const workspace = await registry.open({
      configurationGeneration: 1,
      directory: root,
    });
    expect(await registry.get(workspace.workspaceId)).toBe(workspace);
    identity = original + 1n;
    await expect(registry.get(workspace.workspaceId)).rejects.toMatchObject({
      code: "workspace_mismatch",
      details: { drift: ["checkoutIdentity"] },
    });
  },
);

test("cached handles reject checkout replacement and removal", async () => {
  const parent = await temporary("ast-mcp-workspace-replacement-");
  const checkout = path.join(parent, "checkout");
  const displaced = path.join(parent, "displaced");
  await mkdir(checkout);
  const registry = new WorkspaceRegistry();
  const workspace = await registry.open({
    configurationGeneration: 1,
    directory: checkout,
  });

  const original = await stat(checkout, { bigint: true });
  await rename(checkout, displaced);
  await mkdir(checkout);
  const replacement = await stat(checkout, { bigint: true });
  expect({ dev: replacement.dev, ino: replacement.ino }).not.toEqual({
    dev: original.dev,
    ino: original.ino,
  });
  await expect(registry.get(workspace.workspaceId)).rejects.toMatchObject({
    code: "workspace_mismatch",
  });
  await rm(checkout, { recursive: true });
  await expect(registry.get(workspace.workspaceId)).rejects.toMatchObject({
    code: "workspace_not_found",
  });
});

test("status retains healthy handles when another checkout becomes inaccessible", async () => {
  const parent = await temporary("ast-mcp-workspace-status-isolation-");
  const healthy = path.join(parent, "healthy");
  const inaccessible = path.join(parent, "inaccessible");
  await Promise.all([mkdir(healthy), mkdir(inaccessible)]);
  let unavailable: string | undefined;
  const registry = new WorkspaceRegistry(async (target, options) => {
    if (target === unavailable) throw new Error("Checkout access lost");
    return stat(target, options);
  });
  const first = await registry.open({
    configurationGeneration: 1,
    directory: healthy,
  });
  const second = await registry.open({
    configurationGeneration: 1,
    directory: inaccessible,
  });
  expect(registry.openingDirectory(first.workspaceId)).toBe(healthy);
  unavailable = second.checkoutRoot;
  const status = await registry.status();
  expect(status.workspaces.map((workspace) => workspace.workspaceId)).toEqual([
    first.workspaceId,
  ]);
  await expect(
    registry.get(second.selectionWorkspaceId!),
  ).rejects.toMatchObject({
    code: "workspace_not_found",
  });
  expect(await registry.get(first.selectionWorkspaceId!)).toBe(first);
});

test("cached handles validate configuration, revision, and storage coordinates", async () => {
  const root = await temporary("ast-mcp-workspace-coordinate-drift-");
  const registry = new WorkspaceRegistry();
  const workspace = await registry.open({
    configurationGeneration: 3,
    directory: root,
  });
  await expect(
    registry.get(workspace.workspaceId, { configurationGeneration: 4 }),
  ).rejects.toMatchObject({ code: "workspace_mismatch" });
  await expect(
    registry.get(workspace.workspaceId, {
      revisionId: "revision:v1:".concat("0".repeat(64)),
    }),
  ).rejects.toMatchObject({ code: "workspace_mismatch" });
  await expect(
    registry.get(workspace.workspaceId, {
      storageDomainId: "storage-domain:v1:".concat("0".repeat(64)),
    }),
  ).rejects.toMatchObject({ code: "workspace_mismatch" });
});

test("symlink aliases canonicalize and non-Git roots remain usable", async () => {
  const root = await temporary("ast-mcp-workspace-alias-");
  const repository = path.join(root, "repository");
  const alias = path.join(root, "alias");
  await mkdir(repository);
  await symlink(
    repository,
    alias,
    process.platform === "win32" ? "junction" : "dir",
  );
  const registry = new WorkspaceRegistry();
  const [direct, linked] = await Promise.all([
    registry.open({ configurationGeneration: 1, directory: repository }),
    registry.open({ configurationGeneration: 1, directory: alias }),
  ]);

  expect(direct.git.isGit).toBe(false);
  expect(linked.checkoutRoot).toBe(direct.checkoutRoot);
  expect(linked.repositoryId).toBe(direct.repositoryId);
  expect(linked.workspaceId).toBe(direct.workspaceId);
});
