import path from "node:path";

type ConfigLayer = {
  paths?: Array<{ path: string; [key: string]: unknown }>;
  safety?: { [key: string]: unknown };
  workspace?: {
    roots?: string[];
    worktrees?: "include" | "request" | "ignore";
  };
  [key: string]: unknown;
};

function resolvedPath(value: string, base: string): string {
  return path.resolve(base, value);
}

export function normalizeConfigLayer<T extends ConfigLayer>(
  value: T,
  filePath: string,
): T {
  const base = path.dirname(filePath);
  return {
    ...value,
    paths: value.paths?.map((rule) => ({
      ...rule,
      path: resolvedPath(rule.path, base),
    })),
    safety: value.safety,
    workspace: value.workspace
      ? {
          ...value.workspace,
          roots: value.workspace.roots?.map((item) => resolvedPath(item, base)),
        }
      : value.workspace,
  } as T;
}

const pathKeys = new Set([
  "destination",
  "file",
  "filePath",
  "filePaths",
  "path",
  "paths",
  "root",
]);
const keyedBatchExclusions = new Set([
  "files",
  "filePaths",
  "path",
  "paths",
  "root",
]);

export function collectRequestPaths(value: unknown): string[] {
  const paths: string[] = [];
  visitRequestPaths(value, paths);
  return paths;
}

function visitArrayPaths(values: unknown[], paths: string[], key?: string) {
  for (const value of values) visitRequestPaths(value, paths, key);
}

function visitObjectPaths(
  value: Record<string, unknown>,
  paths: string[],
  key?: string,
) {
  for (const [childKey, child] of Object.entries(value)) {
    if (isKeyedBatchPath(key, childKey, child)) paths.push(childKey);
    visitRequestPaths(child, paths, childKey);
  }
}

function visitRequestPaths(
  value: unknown,
  paths: string[],
  key?: string,
): void {
  if (typeof value === "string") {
    if (key && pathKeys.has(key)) paths.push(value);
    return;
  }
  if (Array.isArray(value)) {
    visitArrayPaths(value, paths, key);
    return;
  }
  if (value && typeof value === "object")
    visitObjectPaths(value as Record<string, unknown>, paths, key);
}

function isKeyedBatchPath(
  parentKey: string | undefined,
  childKey: string,
  child: unknown,
): boolean {
  const isBatchEntry =
    parentKey === "files" ||
    (parentKey === undefined && !keyedBatchExclusions.has(childKey));
  return (
    isBatchEntry &&
    Boolean(child) &&
    typeof child === "object" &&
    !Array.isArray(child)
  );
}
