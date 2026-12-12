import path from "node:path";

import { currentWorkspace } from "../intelligence/workspace/context.ts";

function relative(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

/**
 * Display-only path: repo-relative POSIX inside `checkoutRoot`, else
 * root-relative POSIX inside `root`, else the absolute file. Never `../`.
 */
export function displayPath(
  root: string,
  file: string,
  checkoutRoot?: string,
): string {
  for (const base of [checkoutRoot, root]) {
    if (!base) continue;
    const candidate = relative(base, file);
    if (
      candidate &&
      candidate !== ".." &&
      !candidate.startsWith("../") &&
      !path.isAbsolute(candidate)
    )
      return candidate;
  }
  return file.split(path.sep).join("/");
}

/**
 * Result path for a resolved absolute file: display-relative under the
 * selected workspace (or an explicit checkout root), else the resolved
 * absolute path. Never echoes the caller's raw input spelling.
 */
export function resultPathFor(resolved: string, checkoutRoot?: string): string {
  const root = checkoutRoot ?? currentWorkspace()?.checkoutRoot;
  return root
    ? displayPath(root, resolved, root)
    : resolved.split(path.sep).join("/");
}

/** Selection id to echo beside display-relative paths so callers can re-supply it. */
export function workspaceIdForResult(): string | undefined {
  const workspace = currentWorkspace();
  return workspace?.selectionWorkspaceId ?? workspace?.workspaceId;
}
