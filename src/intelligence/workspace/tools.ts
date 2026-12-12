import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import { withResolvedConfig } from "../../config/index.ts";
import {
  toolFailure,
  toolOutputSchema,
  toolSuccess,
} from "../../helpers/mcp-schema.ts";
import type { ConfiguredExecution } from "../../tools/configured.ts";
import type { IntelligenceToolService } from "../../tools/intelligence.ts";
import {
  RevisionSelectorSchema,
  StoragePlacementSchema,
  WorkspaceIdSchema,
} from "../contracts/index.ts";
import {
  publicWorkspace,
  withWorkspaceContext,
  type WorkspaceHandle,
} from "./context.ts";

type IndexSummary =
  | {
      available: true;
      generationId: string | null;
      status: string;
      stale: boolean;
    }
  | { available: false };

// Best-effort: a failed or malformed status read surfaces available:false
// (never an unverified available:true) and never fails workspace_open. A
// pending read with no retained generation throws
// intelligence_refresh_pending in the service lane before returning any
// result; that is a known state, surfaced as available:true/stale with
// the same background refresh kick as a stale read.
function isIndexRefreshPending(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    (error as { code?: unknown }).code === "intelligence_refresh_pending"
  );
}

async function surfaceIndex(
  service: IntelligenceToolService | undefined,
  workspace: WorkspaceHandle,
  signal?: AbortSignal,
): Promise<IndexSummary> {
  if (!service) return { available: false };
  const workspaceId = workspace.selectionWorkspaceId ?? workspace.workspaceId;
  const kickRefresh = () => {
    void Promise.resolve()
      .then(() => service.index({ action: "refresh", workspaceId }, workspace))
      .catch(() => {});
  };
  try {
    const result = await service.indexStatus(
      workspace,
      { workspaceId, maxRowsPerTable: 1, timeoutMs: 1000 },
      signal,
    );
    if (!result || typeof result !== "object") return { available: false };
    const record = result as {
      freshness?: { reason?: unknown; stale?: unknown };
      generation?: unknown;
      generationId?: unknown;
    };
    const generationId =
      typeof record.generation === "string"
        ? record.generation
        : typeof record.generationId === "string"
          ? record.generationId
          : null;
    const stale =
      record.freshness?.stale === true ||
      record.freshness?.reason === "index_refresh_pending";
    if (stale) kickRefresh();
    return {
      available: true,
      generationId,
      stale,
      status: stale ? "stale" : generationId ? "ready" : "empty",
    };
  } catch (error) {
    if (isIndexRefreshPending(error)) {
      kickRefresh();
      return {
        available: true,
        generationId: null,
        stale: true,
        status: "pending",
      };
    }
    return { available: false };
  }
}

export default function registerWorkspaceTools(
  server: McpServer,
  execute: ConfiguredExecution,
  service?: IntelligenceToolService,
): void {
  server.registerTool(
    "workspace_open",
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description:
        "Opens an absolute checkout or repository directory for this server session and returns its validated workspace, Git revision, configuration, and storage identities.",
      inputSchema: z
        .object({
          directory: z.string().min(1),
          revision: RevisionSelectorSchema.optional(),
          storage: StoragePlacementSchema.optional(),
        })
        .strict(),
      outputSchema: toolOutputSchema,
      title: "Open Workspace",
    },
    async (input, context) => {
      try {
        if (!execute.openWorkspace && !execute.openWorkspaceConfigured)
          throw new Error("Workspace registry is unavailable");
        const configured = execute.openWorkspaceConfigured
          ? await execute.openWorkspaceConfigured(input, context)
          : null;
        const opened =
          configured?.workspace ??
          (await execute.openWorkspace!(input, context));
        const signal =
          context?.mcpReq?.signal ??
          (context as { signal?: AbortSignal } | undefined)?.signal;
        const readIndex = () => surfaceIndex(service, opened, signal);
        // The status read and refresh kick run under the opened
        // workspace's resolved config, never the launch-cwd fallback.
        const index = await withWorkspaceContext(opened, () =>
          configured
            ? withResolvedConfig(configured.config, readIndex)
            : readIndex(),
        );
        return toolSuccess({
          workspace: { ...publicWorkspace(opened), index },
        });
      } catch (error) {
        return toolFailure(error);
      }
    },
  );

  server.registerTool(
    "workspace_status",
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description:
        "Returns workspace, repository, Git, revision, storage, and working-state identities for this server session.",
      inputSchema: z
        .object({ workspaceId: WorkspaceIdSchema.optional() })
        .strict(),
      outputSchema: toolOutputSchema,
      title: "Inspect Workspace Status",
    },
    async ({ workspaceId }, context) => {
      try {
        if (!execute.workspaceStatus)
          throw new Error("Workspace registry is unavailable");
        const status = await execute.workspaceStatus(workspaceId, context);
        return toolSuccess({
          selected: status.selected ? publicWorkspace(status.selected) : null,
          workspaces: status.workspaces.map(publicWorkspace),
        });
      } catch (error) {
        return toolFailure(error);
      }
    },
  );
}
