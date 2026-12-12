import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";

import type { McpServer, ServerContext } from "@modelcontextprotocol/server";

import { configRequestPaths, withResolvedConfig } from "../config";
import { configurationResolutionOptions } from "../config/identity";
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
import { assertReadableTree } from "../runtime/path-policy";
import { canonicalPathWithin } from "../runtime/path-utils";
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

const SETTLED_BATCH_TOOLS = new Set([
  "file_read",
  "file_hash",
  "file_capabilities",
]);

// Settled per-item outcomes stand only for partial success. When every item
// in a batch rejects, surface the first failure as a top-level tool error
// (pre-branch envelope). Converted here, inside telemetry.run, so the
// failure is recorded as operational_error rather than success.
function settledBatchFailure(result: unknown): Error | undefined {
  if (!Array.isArray(result) || result.length === 0) return undefined;
  if (
    !result.every(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        (item as { status?: unknown }).status === "rejected" &&
        (item as { error?: unknown }).error !== null &&
        typeof (item as { error?: unknown }).error === "object",
    )
  )
    return undefined;
  const first = (
    result[0] as {
      error: {
        code?: string;
        details?: unknown;
        message: string;
        retryable?: boolean;
        suggestedNextCall?: string;
      };
    }
  ).error;
  const remainingErrors = (
    result.slice(1) as Array<{
      error: {
        code?: string;
        message: string;
        retryable?: boolean;
        suggestedNextCall?: string;
      };
    }>
  ).map((item) => ({
    message: item.error.message,
    ...(item.error.code !== undefined ? { code: item.error.code } : {}),
    ...(typeof item.error.retryable === "boolean"
      ? { retryable: item.error.retryable }
      : {}),
    ...(item.error.suggestedNextCall !== undefined
      ? { suggestedNextCall: item.error.suggestedNextCall }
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

function requestSignal(context?: ServerContext): AbortSignal | undefined {
  return (
    context?.mcpReq?.signal ??
    (context as { signal?: AbortSignal } | undefined)?.signal
  );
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
    const runOperation = async () => {
      const result = await operation(requestSignal(context));
      if (SETTLED_BATCH_TOOLS.has(tool)) {
        const failure = settledBatchFailure(result);
        if (failure) throw failure;
      }
      return result;
    };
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
      withWorkspaceGitContext({ signal: requestSignal(context) }, () =>
        telemetry
          ? telemetry.run(tool, () =>
              executeConfigured(args, operation, context, tool),
            )
          : executeConfigured(args, operation, context, tool),
      ),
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
        telemetry ? telemetry.run("workspace_open", open) : open(),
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
      telemetry
        ? telemetry.run("workspace_status", () =>
            workspaceStatus(workspaceId, context),
          )
        : workspaceStatus(workspaceId, context),
    );
  server.server.setNotificationHandler("notifications/roots/list_changed", () =>
    execute.refreshRoots?.(),
  );
  return execute;
}
