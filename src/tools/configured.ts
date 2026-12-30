import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";

import type { McpServer, ServerContext } from "@modelcontextprotocol/server";

import { configRequestPaths, withResolvedConfig } from "../config";
import { configurationResolutionOptions } from "../config/identity";
import { PATCH_STRATEGIES } from "../config/patch-strategies";
import { configRegistry, type ConfigSnapshot } from "../config/registry";
import { toolFailure, toolSuccess } from "../helpers/mcp-schema";
import type {
  RevisionSelector,
  StoragePlacement,
} from "../intelligence/contracts/index.ts";
import type { GenerationDependencies } from "../intelligence/generation/index.ts";
import { withLanceMutationLifecycle } from "../intelligence/mutation/index.ts";
import { withWorkspaceGitContext } from "../intelligence/workspace/git.ts";
import {
  currentWorkspace,
  WorkspaceError,
  type WorkspaceExpectations,
  type WorkspaceHandle,
  WorkspaceRegistry,
  withWorkspaceContext,
} from "../intelligence/workspace/index.ts";
import { withApprovalContext } from "../runtime/approval";
import { localPath, localReporter } from "../runtime/debug-log";
import type { BatchOutcome } from "../runtime/file-read";
import { assertReadableTree } from "../runtime/path-policy";
import { canonicalPathWithin } from "../runtime/path-utils";
import { withPressurePhase } from "../runtime/pressure";
import type { Telemetry } from "../runtime/telemetry";

interface WorkspaceMemo {
  handles: Map<string, WorkspaceHandle>;
}

const workspaceMemo = new AsyncLocalStorage<WorkspaceMemo>();

function withWorkspaceMemo<T>(operation: () => T): T {
  if (workspaceMemo.getStore()) return operation();
  return workspaceMemo.run({ handles: new Map() }, operation);
}

function memoizeWorkspace(workspace: WorkspaceHandle): void {
  const memo = workspaceMemo.getStore();
  if (!memo) return;
  memo.handles.set(workspace.workspaceId, workspace);
  if (workspace.selectionWorkspaceId)
    memo.handles.set(workspace.selectionWorkspaceId, workspace);
}

function expectationsMatch(
  workspace: WorkspaceHandle,
  workspaceId: string,
  expectations: WorkspaceExpectations,
): boolean {
  if (
    workspaceId !== workspace.workspaceId &&
    workspaceId !== workspace.selectionWorkspaceId
  )
    return false;
  if (
    expectations.configurationGeneration !== undefined &&
    expectations.configurationGeneration !== workspace.configurationGeneration
  )
    return false;
  if (
    expectations.revisionId !== undefined &&
    expectations.revisionId !== workspace.selectedRevision.revisionId
  )
    return false;
  if (
    expectations.storageDomainId !== undefined &&
    expectations.storageDomainId !== workspace.storageDomain.domainId
  )
    return false;
  return true;
}

async function memoizedGet(
  registry: WorkspaceRegistry,
  workspaceId: string,
  expectations: WorkspaceExpectations = {},
): Promise<WorkspaceHandle> {
  const memo = workspaceMemo.getStore();
  const cached = memo?.handles.get(workspaceId);
  if (cached && expectationsMatch(cached, workspaceId, expectations))
    return cached;
  const workspace = await registry.get(workspaceId, expectations);
  memoizeWorkspace(workspace);
  memo?.handles.set(workspaceId, workspace);
  return workspace;
}

export interface OpenConfiguredWorkspace {
  directory: string;
  revision?: RevisionSelector;
  storage?: StoragePlacement;
  retainedWorkspace?: WorkspaceHandle;
}

export interface ConfiguredExecution {
  clientRoots?(context?: ServerContext): Promise<string[]>;
  configurationSnapshot?(
    context?: ServerContext,
  ): Promise<Readonly<ConfigSnapshot>>;
  generationDependencies?: GenerationDependencies;
  openWorkspace?(
    input: OpenConfiguredWorkspace,
    context?: ServerContext,
  ): Promise<WorkspaceHandle>;
  openWorkspaceConfigured?(
    input: OpenConfiguredWorkspace,
    context?: ServerContext,
  ): Promise<{
    config: Awaited<ReturnType<typeof configRegistry.get>>;
    workspace: WorkspaceHandle;
  }>;
  refreshRoots?(): void;
  workspaceRegistry?: WorkspaceRegistry;
  workspaceStatus?(
    workspaceId?: string,
    context?: ServerContext,
  ): Promise<Awaited<ReturnType<WorkspaceRegistry["status"]>>>;
  <T>(
    args: unknown,
    operation: (signal?: AbortSignal) => Promise<T>,
    context?: ServerContext,
    tool?: string,
  ): Promise<T>;
}

export async function executeFileMutation<T>(
  execute: ConfiguredExecution,
  args: unknown,
  operation: (signal?: AbortSignal) => Promise<T>,
  context: ServerContext,
  tool: string,
) {
  try {
    return toolSuccess(
      await execute(
        args,
        (signal) =>
          withLanceMutationLifecycle(() => operation(signal), { signal }),
        context,
        tool,
      ),
    );
  } catch (error) {
    return toolFailure(error);
  }
}

function recordFileItems(args: unknown, tool: string) {
  const report = localReporter();
  if (!report || !tool.startsWith("file_") || !args || typeof args !== "object")
    return;
  const input = args as { files?: unknown; filePaths?: unknown };
  const files = input.files ?? input.filePaths;
  function item(index: number, target: unknown, metadata?: unknown) {
    const values = metadata as
      | { lines?: unknown; patchStrategy?: unknown }
      | undefined;
    const lines = values?.lines;
    const strategy = values?.patchStrategy;
    report?.({
      event: "item",
      index,
      path: localPath(target),
      range:
        Array.isArray(lines) &&
        lines.length === 2 &&
        lines.every(Number.isSafeInteger)
          ? lines
          : undefined,
      strategy: PATCH_STRATEGIES.find((name) => name === strategy),
    });
  }
  if (Array.isArray(files))
    files.forEach((value, index) =>
      item(index, typeof value === "string" ? value : value?.filePath, value),
    );
  else if (files && typeof files === "object")
    Object.entries(files).forEach(([key, value], index) =>
      item(index, key, value),
    );
}

const SETTLED_BATCH_TOOLS = new Set([
  "file_read",
  "file_hash",
  "file_capabilities",
]);

// Settled per-item outcomes stand only for partial success. When every item
// in a batch rejects, surface the first failure as a top-level tool error
// without changing which original failure telemetry observes.
function settledBatchFailure(
  result: unknown,
  telemetry?: Telemetry,
): Error | undefined {
  if (!Array.isArray(result) || result.length === 0) return undefined;
  if (
    !result.every(
      (item) =>
        item?.status === "fulfilled" ||
        (item?.status === "rejected" &&
          item.error &&
          typeof item.error === "object"),
    )
  )
    return undefined;
  const items = result as BatchOutcome<unknown>[];
  const rejected = items.filter((item) => item.status === "rejected");
  if (rejected.length) telemetry?.recordBatch(items);
  if (rejected.length !== items.length) return undefined;
  const [{ error: first }, ...remaining] = rejected;
  const remainingErrors = remaining.map(({ error: { details, ...error } }) => ({
    ...error,
    ...(details &&
    typeof details === "object" &&
    "stage" in details &&
    details.stage === "read"
      ? { details }
      : {}),
  }));
  let details = first.details;
  if (remainingErrors.length > 0) {
    details =
      details !== null && typeof details === "object" && !Array.isArray(details)
        ? { ...(details as Record<string, unknown>), errors: remainingErrors }
        : {
            ...(details !== undefined ? { cause: details } : {}),
            errors: remainingErrors,
          };
  }
  return Object.assign(new Error(first.message), {
    ...(first.code !== undefined ? { code: first.code } : {}),
    ...(details !== undefined ? { details } : {}),
    ...(typeof first.retryable === "boolean"
      ? { retryable: first.retryable }
      : {}),
    ...(first.suggestedNextCall !== undefined
      ? { suggestedNextCall: first.suggestedNextCall }
      : {}),
  });
}

// The SDK cancellation signal does not always include HTTP peer disconnects.
// Keep it request-local even when a legacy transport serves concurrent POSTs.
export const httpRequestSignal = new AsyncLocalStorage<AbortSignal>();

function requestSignal(context?: ServerContext): AbortSignal | undefined {
  const protocol =
    context?.mcpReq?.signal ??
    (context as { signal?: AbortSignal } | undefined)?.signal;
  const http = httpRequestSignal.getStore();
  return http && protocol && http !== protocol
    ? AbortSignal.any([http, protocol])
    : (http ?? protocol);
}

export const localExecution: ConfiguredExecution = async (
  args,
  operation,
  context,
  tool,
) =>
  withWorkspaceGitContext({ signal: requestSignal(context) }, async () =>
    withResolvedConfig(
      await configRegistry.get({ requestPaths: configRequestPaths(args) }),
      async () => {
        requestSignal(context)?.throwIfAborted();
        const result = await operation(requestSignal(context));
        if (tool && SETTLED_BATCH_TOOLS.has(tool)) {
          const failure = settledBatchFailure(result);
          if (failure) throw failure;
        }
        return result;
      },
    ),
  );

async function configuredWorkspace(
  registry: WorkspaceRegistry,
  input: OpenConfiguredWorkspace,
  clientRoots: string[],
  approval: {
    context?: ServerContext;
    server: McpServer;
    tool: string;
    requestScoped?: boolean;
  },
  fileOperation = false,
  launchCwd?: string,
): Promise<{
  config: Awaited<ReturnType<typeof configRegistry.get>>;
  workspace: WorkspaceHandle;
}> {
  let projectRoot: string | undefined;
  if (clientRoots.length) {
    projectRoot = await registry.selectDirectory(clientRoots, [
      input.directory,
    ]);
  } else if (!fileOperation) {
    const hostConfig = await configRegistry.get({ launchCwd });
    if (
      hostConfig.sources.project &&
      canonicalPathWithin(hostConfig.projectRoot, input.directory)
    )
      projectRoot = hostConfig.projectRoot;
    await withResolvedConfig(hostConfig, () =>
      withApprovalContext(approval, async () => {
        assertReadableTree(hostConfig, input.directory);
      }),
    );
  }
  const resolution = {
    clientRoots,
    cwd: input.directory,
    launchCwd,
    requestPaths: [input.directory],
  };
  const config = await configRegistry.get(resolution);
  if (config.sources.project) {
    const configuredRoot = path.dirname(config.sources.project);
    if (!projectRoot || canonicalPathWithin(projectRoot, configuredRoot))
      projectRoot = configuredRoot;
  }
  if (projectRoot && !canonicalPathWithin(projectRoot, input.directory))
    projectRoot = undefined;
  const workspace = await registry.open({
    directory: input.directory,
    projectRoot,
    retainedWorkspace: input.retainedWorkspace,
    revision: input.revision,
    async resolveRoot(root, directory) {
      if (root !== directory) {
        resolution.cwd = root;
        resolution.requestPaths = [root];
      }
      const selected = await configRegistry.get(resolution);
      if (!fileOperation)
        await withResolvedConfig(selected, () =>
          withApprovalContext(approval, async () => {
            assertReadableTree(selected, root);
          }),
        );
      const storageResolution = configurationResolutionOptions(selected);
      return {
        configurationGeneration: selected.generation,
        env: storageResolution?.env,
        home: storageResolution?.home,
        platform: storageResolution?.platform,
        storage: input.storage ?? selected.intelligence.storage.placement,
      };
    },
  });
  memoizeWorkspace(workspace);
  const current = await configRegistry.get(resolution);
  if (workspace.configurationGeneration !== current.generation)
    throw new WorkspaceError(
      "workspace_mismatch",
      "Configuration changed while the workspace was opening",
      {
        drift: ["configurationGeneration"],
        workspaceId: workspace.workspaceId,
      },
      true,
      "workspace_open",
    );
  const verified = await memoizedGet(
    registry,
    workspace.selectionWorkspaceId ?? workspace.workspaceId,
    {
      configurationGeneration: current.generation,
      revisionId:
        workspace.selectedRevision.selector.kind === "working"
          ? undefined
          : workspace.selectedRevision.revisionId,
      storageDomainId: workspace.storageDomain.domainId,
    },
  );
  return { config: current, workspace: verified };
}

function fileSelectionPaths(roots: string[], requestPaths: string[]): string[] {
  const directories = roots.map((root) =>
    root.startsWith("file:") ? Bun.fileURLToPath(new URL(root)) : root,
  );
  return requestPaths.filter(
    (request) =>
      !path.isAbsolute(request) ||
      directories.some((root) => canonicalPathWithin(root, request)),
  );
}

function isFileOperation(tool: string): boolean {
  return (
    tool.startsWith("file_") ||
    tool === "document_query" ||
    tool === "policy_check"
  );
}

export interface ExecutionOptions {
  clientRootsTimeoutMs?: number;
  launchCwd?: string;
  workspaceRegistry?: WorkspaceRegistry;
  requestScoped?: boolean;
}

export function configuredExecution(
  server: McpServer,
  telemetry?: Telemetry,
  options: ExecutionOptions = {},
): ConfiguredExecution {
  const registry = options.workspaceRegistry ?? new WorkspaceRegistry();
  const workspaceDirectory = (workspace: WorkspaceHandle) =>
    registry.openingDirectory(
      workspace.selectionWorkspaceId ?? workspace.workspaceId,
    ) ?? workspace.checkoutRoot;
  let rootsPromise: Promise<string[]> | undefined;
  const cachedClientRoots = (context?: ServerContext) => {
    // Modern MCP carries request capabilities and does not permit legacy roots RPCs.
    if (context?.mcpReq?.envelope) return Promise.resolve([]);
    if (!rootsPromise) {
      const capabilities = server.server.getClientCapabilities();
      if (!capabilities?.roots) return Promise.resolve([]);
      const timeoutMs = options.clientRootsTimeoutMs ?? 5000;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const request = Promise.resolve().then(() =>
        server.server.listRoots(undefined, {
          signal: controller.signal,
          timeout: timeoutMs,
        }),
      );
      const pending = Promise.race([
        request.then(({ roots }) => roots.map((root) => root.uri)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = Object.assign(
              new Error(
                "Client roots request timed out; check the MCP connection and retry",
              ),
              {
                code: "timeout",
                retryable: true,
                suggestedNextCall: "workspace_open",
              },
            );
            reject(error);
            controller.abort(error);
          }, timeoutMs);
          timer.unref?.();
        }),
      ]).finally(() => clearTimeout(timer));
      rootsPromise = pending;
      void pending.catch(() => {
        if (rootsPromise === pending) rootsPromise = undefined;
      });
    }
    return rootsPromise;
  };
  const clientRoots = async (context?: ServerContext): Promise<string[]> => {
    const signal = requestSignal(context);
    signal?.throwIfAborted();
    const pending = cachedClientRoots(context);
    if (!signal) return pending;
    let abort: (() => void) | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
        }),
      ]);
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
    }
  };
  const executeConfigured: ConfiguredExecution = async (
    args,
    operation,
    context,
    tool = "ast-mcp",
  ) => {
    const runOperation = () => {
      const signal = requestSignal(context);
      if (!SETTLED_BATCH_TOOLS.has(tool)) return operation(signal);
      return withPressurePhase(tool, "read", async () => {
        const result = await operation(signal);
        const failure = settledBatchFailure(result, telemetry);
        if (failure) throw failure;
        return result;
      });
    };
    recordFileItems(args, tool);
    const roots = await clientRoots(context);
    const requestPaths = configRequestPaths(args);
    const request = registry.request(args);
    let workspace =
      request.workspaceId === undefined
        ? undefined
        : await memoizedGet(registry, request.workspaceId);
    if (workspace) {
      if (request.workspaceId !== undefined || !isFileOperation(tool))
        await registry.validateRequestPaths(
          workspace,
          requestPaths,
          isFileOperation(tool),
        );
      const current = await configRegistry.get({
        clientRoots: roots,
        cwd: workspaceDirectory(workspace),
        launchCwd: options.launchCwd,
        requestPaths: [workspaceDirectory(workspace)],
      });
      workspace = await memoizedGet(
        registry,
        workspace.selectionWorkspaceId ?? workspace.workspaceId,
        {
          configurationGeneration: current.generation,
          revisionId:
            workspace.selectedRevision.selector.kind === "working"
              ? undefined
              : workspace.selectedRevision.revisionId,
          storageDomainId: workspace.storageDomain.domainId,
        },
      );
    }
    const directory =
      (workspace ? workspaceDirectory(workspace) : undefined) ??
      (await registry.selectDirectory(
        roots,
        isFileOperation(tool)
          ? fileSelectionPaths(roots, requestPaths)
          : requestPaths,
      ));
    if (!directory) {
      if (request.revision !== undefined)
        throw Object.assign(
          new Error("Explicit revisions require a selected workspace"),
          {
            code: "workspace_required",
            retryable: true,
            suggestedNextCall: "workspace_open",
          },
        );
      const config = await configRegistry.get({
        launchCwd: options.launchCwd,
        requestPaths,
      });
      return withResolvedConfig(config, () => {
        telemetry?.select(config);
        return withApprovalContext(
          { context, server, tool, requestScoped: options.requestScoped },
          runOperation,
        );
      });
    }

    const opened = await configuredWorkspace(
      registry,
      {
        directory,
        revision: request.revision ?? workspace?.selectedRevision.selector,
        storage: workspace?.storageDomain.placement,
        retainedWorkspace:
          request.revision === undefined ||
          JSON.stringify(request.revision) ===
            JSON.stringify(workspace?.selectedRevision.selector)
            ? workspace
            : undefined,
      },
      roots,
      { context, server, tool, requestScoped: options.requestScoped },
      isFileOperation(tool),
      options.launchCwd,
    );
    if (
      workspace &&
      (opened.workspace.checkoutRoot !== workspace.checkoutRoot ||
        opened.workspace.configurationGeneration !==
          workspace.configurationGeneration ||
        (JSON.stringify(opened.workspace.selectedRevision.selector) ===
          JSON.stringify(workspace.selectedRevision.selector) &&
          (opened.workspace.storageDomain.domainId !==
            workspace.storageDomain.domainId ||
            (opened.workspace.selectionWorkspaceId ??
              opened.workspace.workspaceId) !==
              (workspace.selectionWorkspaceId ?? workspace.workspaceId))))
    )
      throw new WorkspaceError(
        "workspace_mismatch",
        "The selected workspace changed while the request was opening",
        { workspaceId: workspace.workspaceId },
        true,
        "workspace_open",
      );
    workspace = opened.workspace;
    if (request.workspaceId !== undefined || !isFileOperation(tool))
      await registry.validateRequestPaths(
        workspace,
        requestPaths,
        isFileOperation(tool),
      );
    return withResolvedConfig(opened.config, () => {
      telemetry?.select(opened.config);
      return withWorkspaceContext(workspace, () =>
        withApprovalContext(
          { context, server, tool, requestScoped: options.requestScoped },
          runOperation,
        ),
      );
    });
  };
  const execute: ConfiguredExecution = (
    args,
    operation,
    context,
    tool = "ast-mcp",
  ) =>
    withWorkspaceMemo(() =>
      withWorkspaceGitContext({ signal: requestSignal(context) }, () => {
        const dispatch = () =>
          withPressurePhase(
            tool,
            "dispatch",
            () => executeConfigured(args, operation, context, tool),
            {
              // Modern HTTP can suppress the reply entirely after a disconnect.
              result: () =>
                httpRequestSignal.getStore()?.aborted ? "disconnected" : "ok",
              error: () =>
                httpRequestSignal.getStore()?.aborted
                  ? "disconnected"
                  : "rejected",
            },
          );
        return telemetry ? telemetry.run(tool, dispatch) : dispatch();
      }),
    );
  execute.clientRoots = clientRoots;
  execute.configurationSnapshot = async (context) => {
    const workspace = currentWorkspace();
    const directory = workspace ? workspaceDirectory(workspace) : undefined;
    const snapshot = await configRegistry.snapshot({
      clientRoots: await clientRoots(context),
      cwd: directory,
      launchCwd: options.launchCwd,
      requestPaths: directory ? [directory] : undefined,
    });
    if (workspace && snapshot.generation !== workspace.configurationGeneration)
      throw new WorkspaceError(
        "workspace_mismatch",
        "Configuration changed after the workspace was opened",
        {
          drift: ["configurationGeneration"],
          workspaceId: workspace.workspaceId,
        },
        true,
        "workspace_open",
      );
    return snapshot;
  };
  execute.generationDependencies = {
    mcpClients: {
      host: {
        capabilities: {
          get sampling() {
            return server.server.getClientCapabilities()?.sampling;
          },
        },
        createMessage: (request, context) =>
          server.server.createMessage(request, context),
      },
    },
  };
  const openConfiguredWorkspace = (
    input: OpenConfiguredWorkspace,
    context?: ServerContext,
  ) => {
    const open = async () => {
      const opened = await configuredWorkspace(
        registry,
        input,
        await clientRoots(context),
        {
          context,
          server,
          tool: "workspace_open",
          requestScoped: options.requestScoped,
        },
        false,
        options.launchCwd,
      );
      telemetry?.select(opened.config);
      return opened;
    };
    return withWorkspaceMemo(() =>
      withWorkspaceGitContext({ signal: requestSignal(context) }, () =>
        withPressurePhase("workspace_open", "dispatch", () =>
          telemetry ? telemetry.run("workspace_open", open) : open(),
        ),
      ),
    );
  };
  execute.openWorkspace = async (input, context) =>
    (await openConfiguredWorkspace(input, context)).workspace;
  execute.openWorkspaceConfigured = openConfiguredWorkspace;
  execute.refreshRoots = () => {
    rootsPromise = undefined;
  };
  execute.workspaceRegistry = registry;
  const workspaceStatus: NonNullable<
    ConfiguredExecution["workspaceStatus"]
  > = async (workspaceId, context) => {
    if (workspaceId)
      return executeConfigured(
        { workspaceId },
        () => {
          const selected = currentWorkspace();
          return registry.status(
            selected?.selectionWorkspaceId ?? selected?.workspaceId,
          );
        },
        context,
        "workspace_status",
      );
    if (options.requestScoped) return { selected: null, workspaces: [] };
    const statuses = await Promise.all(
      registry.workspaceIds().map((id) =>
        executeConfigured(
          { workspaceId: id },
          () => {
            const selected = currentWorkspace();
            return registry.status(
              selected?.selectionWorkspaceId ?? selected?.workspaceId,
            );
          },
          context,
          "workspace_status",
        ).catch((error: unknown) => {
          if (
            error instanceof WorkspaceError &&
            ["workspace_not_found", "workspace_mismatch"].includes(error.code)
          )
            return { selected: null, workspaces: [] };
          throw error;
        }),
      ),
    );
    if (!statuses.length)
      telemetry?.select(
        await configRegistry.get({
          clientRoots: await clientRoots(context),
          launchCwd: options.launchCwd,
        }),
      );
    return {
      selected: null,
      workspaces: statuses.flatMap((status) => status.workspaces),
    };
  };
  execute.workspaceStatus = (workspaceId, context) =>
    withWorkspaceGitContext({ signal: requestSignal(context) }, () =>
      withPressurePhase("workspace_status", "dispatch", () =>
        telemetry
          ? telemetry.run("workspace_status", () =>
              workspaceStatus(workspaceId, context),
            )
          : workspaceStatus(workspaceId, context),
      ),
    );
  server.server.setNotificationHandler("notifications/roots/list_changed", () =>
    execute.refreshRoots?.(),
  );
  return execute;
}
