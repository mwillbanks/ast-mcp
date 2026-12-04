import { AsyncLocalStorage } from "node:async_hooks";

import { nestedWorktreeFilter } from "../../runtime/git-worktrees.ts";
import type { WorkspaceContext } from "../contracts/index.ts";
import { WorkspaceError } from "./errors.ts";
import type { GitWorkspaceIdentity } from "./git.ts";

export interface WorkspaceHandle extends WorkspaceContext {
  git: GitWorkspaceIdentity;
  openedAt: string;
  selectionWorkspaceId?: string;
}

/** Public selection stays stable while persisted identities describe content. */
export function publicWorkspace<T extends WorkspaceHandle>(workspace: T) {
  return {
    ...workspace,
    generationWorkspaceId: workspace.workspaceId,
    workspaceId: workspace.selectionWorkspaceId ?? workspace.workspaceId,
  };
}

const activeWorkspace = new AsyncLocalStorage<{
  workspace: WorkspaceHandle;
  nestedFilter?: ReturnType<typeof nestedWorktreeFilter>;
}>();

export function currentWorkspace(): WorkspaceHandle | undefined {
  return activeWorkspace.getStore()?.workspace;
}

export function currentWorkspaceWorktreeFilter() {
  const active = activeWorkspace.getStore();
  if (active)
    return (active.nestedFilter ??= nestedWorktreeFilter(
      active.workspace.checkoutRoot,
    ));
}

export function withWorkspaceContext<T>(
  workspace: WorkspaceHandle,
  operation: () => T,
): T {
  return activeWorkspace.run({ workspace }, operation);
}

export function assertWorkspaceWritable(): void {
  const workspace = currentWorkspace();
  if (!workspace || workspace.writeEligibility.eligible) return;
  throw new WorkspaceError(
    "workspace_read_only",
    "The selected revision is read-only",
    {
      revision: workspace.selectedRevision,
      workspaceId: workspace.workspaceId,
      writeEligibility: workspace.writeEligibility,
    },
    false,
    "workspace_open with revision.kind=working",
  );
}
