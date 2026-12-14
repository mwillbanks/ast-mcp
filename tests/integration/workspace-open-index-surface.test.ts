import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { McpServer } from "@modelcontextprotocol/server";

import { currentConfig } from "../../src/config/index.ts";
import { WorkspaceRegistry } from "../../src/intelligence/workspace/index.ts";
import registerWorkspaceTools from "../../src/intelligence/workspace/tools.ts";
import type { ConfiguredExecution } from "../../src/tools/configured.ts";
import type { IntelligenceToolService } from "../../src/tools/intelligence.ts";

type Handler = (
  input: Record<string, unknown>,
  context: unknown,
) => Promise<{ isError?: boolean; structuredContent?: unknown }>;

const created: string[] = [];

afterEach(async () => {
  await Promise.all(
    created.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

const GENERATION_ID = "generation:v1:".concat("b".repeat(64));

async function setup(
  service?: IntelligenceToolService,
  withConfiguredOpen = false,
) {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "ast-mcp-workspace-open-index-"),
  );
  created.push(root);
  const registry = new WorkspaceRegistry();
  const workspace = await registry.open({
    configurationGeneration: 1,
    directory: root,
  });
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool: (name: string, _definition: unknown, handler: Handler) =>
      handlers.set(name, handler),
  } as unknown as McpServer;
  const execute = Object.assign(
    async <T>(_args: unknown, operation: () => Promise<T>): Promise<T> =>
      operation(),
    {
      openWorkspace: async () => workspace,
      workspaceStatus: async () => registry.status(workspace.workspaceId),
      ...(withConfiguredOpen
        ? {
            openWorkspaceConfigured: async () => ({
              config: { projectRoot: root },
              workspace,
            }),
          }
        : {}),
    },
  ) as unknown as ConfiguredExecution;
  registerWorkspaceTools(server, execute, service);
  return {
    root,
    workspace,
    selectionWorkspaceId:
      workspace.selectionWorkspaceId ?? workspace.workspaceId,
    open: async (context: unknown = {}) =>
      handlers.get("workspace_open")!({ directory: root }, context),
    status: async (input: Record<string, unknown> = {}) =>
      handlers.get("workspace_status")!(input, {}),
  };
}

function openedWorkspace(result: { structuredContent?: unknown }): {
  index: unknown;
  workspaceId: string;
} {
  const data = (
    result.structuredContent as {
      data: { workspace: { index: unknown; workspaceId: string } };
    }
  ).data;
  return {
    index: data.workspace.index,
    workspaceId: data.workspace.workspaceId,
  };
}

function fakeService(
  indexStatus: () => Promise<unknown>,
  refreshes: Array<{ input: unknown; workspace: unknown }>,
  statusCalls?: Array<{
    input: unknown;
    signal: unknown;
    workspace: unknown;
  }>,
): IntelligenceToolService {
  return {
    index: async (
      input: { action: string; workspaceId: string },
      workspace: unknown,
    ) => {
      refreshes.push({ input, workspace });
      return {};
    },
    indexStatus: async (
      workspace: unknown,
      input: unknown,
      signal?: AbortSignal,
    ) => {
      statusCalls?.push({ input, signal, workspace });
      return indexStatus();
    },
  } as unknown as IntelligenceToolService;
}

test("workspace_open with no index service surfaces index.available:false and still succeeds", async () => {
  const { open, selectionWorkspaceId } = await setup();
  const result = await open();
  expect(result.isError).not.toBe(true);
  const { index, workspaceId } = openedWorkspace(result);
  expect(index).toEqual({ available: false });
  expect(workspaceId).toBe(selectionWorkspaceId);
});

test("workspace_open with a stale generation surfaces stale:true and kicks a background refresh", async () => {
  const refreshes: Array<{ input: unknown; workspace: unknown }> = [];
  const service = fakeService(
    async () => ({
      freshness: {
        revisionId: "revision:v1:".concat("c".repeat(64)),
        stale: true,
      },
      generation: GENERATION_ID,
    }),
    refreshes,
  );
  const { open, workspace, selectionWorkspaceId } = await setup(service);
  const result = await open();
  expect(result.isError).not.toBe(true);
  const { index, workspaceId } = openedWorkspace(result);
  expect(index).toEqual({
    available: true,
    generationId: GENERATION_ID,
    stale: true,
    status: "stale",
  });
  // Native/live-scan results are unaffected: the workspace identity is intact.
  expect(workspaceId).toBe(selectionWorkspaceId);
  await Promise.resolve();
  await Promise.resolve();
  expect(refreshes).toEqual([
    {
      input: { action: "refresh", workspaceId: selectionWorkspaceId },
      workspace,
    },
  ]);
});

test("workspace_open with a fresh generation surfaces stale:false and does not refresh", async () => {
  const refreshes: Array<{ input: unknown; workspace: unknown }> = [];
  const service = fakeService(
    async () => ({ freshness: {}, generation: GENERATION_ID }),
    refreshes,
  );
  const { open } = await setup(service);
  const result = await open();
  expect(result.isError).not.toBe(true);
  expect(openedWorkspace(result).index).toEqual({
    available: true,
    generationId: GENERATION_ID,
    stale: false,
    status: "ready",
  });
  await Promise.resolve();
  expect(refreshes).toEqual([]);
});

test("workspace_open with no generation yet surfaces an empty index without refreshing", async () => {
  const refreshes: Array<{ input: unknown; workspace: unknown }> = [];
  const service = fakeService(
    async () => ({ freshness: {}, generation: null }),
    refreshes,
  );
  const { open } = await setup(service);
  const result = await open();
  expect(result.isError).not.toBe(true);
  expect(openedWorkspace(result).index).toEqual({
    available: true,
    generationId: null,
    stale: false,
    status: "empty",
  });
  await Promise.resolve();
  expect(refreshes).toEqual([]);
});

test("workspace_open surfaces a pending index read and kicks a background refresh", async () => {
  const refreshes: Array<{ input: unknown; workspace: unknown }> = [];
  const service = fakeService(async () => {
    throw Object.assign(new Error("Intelligence index requires a refresh"), {
      code: "intelligence_refresh_pending",
      retryable: true,
      suggestedNextCall: "index with action=refresh",
    });
  }, refreshes);
  const { open, workspace, selectionWorkspaceId } = await setup(service);
  const result = await open();
  expect(result.isError).not.toBe(true);
  expect(openedWorkspace(result).index).toEqual({
    available: true,
    generationId: null,
    stale: true,
    status: "pending",
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(refreshes).toEqual([
    {
      input: { action: "refresh", workspaceId: selectionWorkspaceId },
      workspace,
    },
  ]);
});

test("workspace_open reads index status under the opened workspace config", async () => {
  const projectRoots: string[] = [];
  const service = {
    index: async () => {
      projectRoots.push((await currentConfig()).projectRoot);
      return {};
    },
    indexStatus: async () => {
      projectRoots.push((await currentConfig()).projectRoot);
      return { freshness: { stale: true }, generation: GENERATION_ID };
    },
  } as unknown as IntelligenceToolService;
  const { open, root } = await setup(service, true);
  const result = await open();
  expect(result.isError).not.toBe(true);
  expect(openedWorkspace(result).index).toMatchObject({
    available: true,
    stale: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  // Both the status read and the background refresh kick must resolve the
  // opened workspace's config, never the launch-cwd fallback.
  expect(root).not.toBe(process.cwd());
  expect(projectRoots).toEqual([root, root]);
});

test("workspace_open reads index status with light bounds and forwards the request signal", async () => {
  const refreshes: Array<{ input: unknown; workspace: unknown }> = [];
  const statusCalls: Array<{
    input: unknown;
    signal: unknown;
    workspace: unknown;
  }> = [];
  const service = fakeService(
    async () => ({ freshness: {}, generation: GENERATION_ID }),
    refreshes,
    statusCalls,
  );
  const { open, workspace, selectionWorkspaceId } = await setup(service);
  const controller = new AbortController();
  const result = await open({ mcpReq: { signal: controller.signal } });
  expect(result.isError).not.toBe(true);
  expect(statusCalls).toEqual([
    {
      input: {
        workspaceId: selectionWorkspaceId,
        maxRowsPerTable: 1,
        timeoutMs: 1000,
      },
      signal: controller.signal,
      workspace,
    },
  ]);
});

test("workspace_open falls back to index.available:false when the status read fails", async () => {
  const refreshes: Array<{ input: unknown; workspace: unknown }> = [];
  const service = fakeService(async () => {
    throw new Error("index unavailable");
  }, refreshes);
  const { open } = await setup(service);
  const result = await open();
  expect(result.isError).not.toBe(true);
  expect(openedWorkspace(result).index).toEqual({ available: false });
  expect(refreshes).toEqual([]);
});

test("workspace_open still succeeds when the background refresh kick rejects", async () => {
  let attempts = 0;
  const service = {
    index: async () => {
      attempts += 1;
      throw new Error("refresh unavailable");
    },
    indexStatus: async () => ({
      freshness: { stale: true },
      generation: GENERATION_ID,
    }),
  } as unknown as IntelligenceToolService;
  const { open } = await setup(service);
  const result = await open();
  expect(result.isError).not.toBe(true);
  expect(openedWorkspace(result).index).toEqual({
    available: true,
    generationId: GENERATION_ID,
    stale: true,
    status: "stale",
  });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(attempts).toBe(1);
});

test("workspace_open still succeeds when the background refresh kick throws synchronously", async () => {
  let attempts = 0;
  const service = {
    index: () => {
      attempts += 1;
      throw new Error("refresh unavailable");
    },
    indexStatus: async () => {
      throw Object.assign(new Error("Intelligence index requires a refresh"), {
        code: "intelligence_refresh_pending",
        retryable: true,
        suggestedNextCall: "index with action=refresh",
      });
    },
  } as unknown as IntelligenceToolService;
  const { open } = await setup(service);
  const result = await open();
  expect(result.isError).not.toBe(true);
  expect(openedWorkspace(result).index).toEqual({
    available: true,
    generationId: null,
    stale: true,
    status: "pending",
  });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(attempts).toBe(1);
});

test("workspace_open surfaces index.available:false for a malformed status result", async () => {
  for (const malformed of [null, "ready", 42]) {
    const refreshes: Array<{ input: unknown; workspace: unknown }> = [];
    const service = fakeService(async () => malformed, refreshes);
    const { open } = await setup(service);
    const result = await open();
    expect(result.isError).not.toBe(true);
    expect(openedWorkspace(result).index).toEqual({ available: false });
    expect(refreshes).toEqual([]);
  }
});

test("workspace_open treats a status result without freshness or generation as empty", async () => {
  for (const empty of [{}, { freshness: { stale: "yes" }, generation: 42 }]) {
    const refreshes: Array<{ input: unknown; workspace: unknown }> = [];
    const service = fakeService(async () => empty, refreshes);
    const { open } = await setup(service);
    const result = await open();
    expect(result.isError).not.toBe(true);
    expect(openedWorkspace(result).index).toEqual({
      available: true,
      generationId: null,
      stale: false,
      status: "empty",
    });
    await Promise.resolve();
    expect(refreshes).toEqual([]);
  }
});

test("workspace_status returns the selected workspace identity", async () => {
  const { selectionWorkspaceId, status } = await setup();
  const result = await status({ workspaceId: selectionWorkspaceId });
  expect(result.isError).not.toBe(true);
  const data = (
    result.structuredContent as {
      data: {
        selected: { workspaceId: string } | null;
        workspaces: Array<{ workspaceId: string }>;
      };
    }
  ).data;
  expect(data.selected?.workspaceId).toBe(selectionWorkspaceId);
  expect(data.workspaces.map((item) => item.workspaceId)).toEqual([
    selectionWorkspaceId,
  ]);
});

test("workspace tools fail cleanly when the registry execution is unavailable", async () => {
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool: (name: string, _definition: unknown, handler: Handler) =>
      handlers.set(name, handler),
  } as unknown as McpServer;
  const execute = Object.assign(
    async <T>(_args: unknown, operation: () => Promise<T>): Promise<T> =>
      operation(),
    {},
  ) as unknown as ConfiguredExecution;
  registerWorkspaceTools(server, execute);
  const opened = await handlers.get("workspace_open")!(
    { directory: "/tmp" },
    {},
  );
  expect(opened.isError).toBe(true);
  const status = await handlers.get("workspace_status")!({}, {});
  expect(status.isError).toBe(true);
});
