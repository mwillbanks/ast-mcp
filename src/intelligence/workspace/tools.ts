import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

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
// (never an unverified available:true) and never fails workspace_open.
// Shortcut: a pending read with no retained generation throws in the
// service lane and lands here; that state already has a refresh pending,
// so no second kick is sent. Revisit if pending-without-generation reads
// ever need their own summary.
async function surfaceIndex(
  service: IntelligenceToolService | undefined,
  workspace: WorkspaceHandle,
): Promise<IndexSummary> {
  if (!service) return { available: false };
  const workspaceId = workspace.selectionWorkspaceId ?? workspace.workspaceId;
  try {
    const result = await service.indexStatus(workspace, { workspaceId });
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
    if (stale) {
      void Promise.resolve()
        .then(() =>
          service.index({ action: "refresh", workspaceId }, workspace),
        )
        .catch(() => {});
    }
    return {
      available: true,
      generationId,
      stale,
      status: stale ? "stale" : generationId ? "ready" : "empty",
    };
  } catch {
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
        if (!execute.openWorkspace)
          throw new Error("Workspace registry is unavailable");
        const opened = await execute.openWorkspace(input, context);
        const index = await withWorkspaceContext(opened, () =>
          surfaceIndex(service, opened),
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
