import { lstat, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { currentConfig, withResolvedConfig } from "../config";
import {
  assertWorkspaceWritable,
  currentWorkspace,
  currentWorkspaceWorktreeFilter,
} from "../intelligence/workspace/index.ts";
import { privateDebugPath } from "./debug-path";
import {
  assertPolicy,
  evaluatePolicy,
  type PathOperation,
} from "./path-policy";
import {
  canonicalizePath,
  canonicalizePathSync,
  canonicalPathWithin,
  containingRoot,
  effectiveWorkspaceRoot,
  pathWithin,
} from "./path-utils";
import { isTransactionLockArtifact } from "./transaction-lock";

function assertPublicPath(filePath: string, roots: string[]): void {
  if (privateDebugPath(filePath))
    throw Object.assign(new Error("Private operator storage"), {
      code: "path_denied",
      retryable: false,
    });
  const lexicalRoot = roots
    .filter((root) => pathWithin(root, filePath))
    .sort((left, right) => right.length - left.length)[0];
  const target = lexicalRoot ? filePath : canonicalizePathSync(filePath);
  const root =
    lexicalRoot ?? containingRoot(roots, target) ?? path.parse(target).root;
  if (isTransactionLockArtifact(target, root))
    throw Object.assign(
      new Error(
        "Coordination artifacts are reserved for internal lock ownership",
      ),
      {
        code: "coordination_artifact_reserved",
        retryable: false,
      },
    );
}

async function realpathOrSelf(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    return filePath;
  }
}

async function configuredRoots(): Promise<string[]> {
  return (await currentConfig()).workspace.roots;
}
function within(root: string, target: string): boolean {
  return canonicalPathWithin(root, target);
}

async function workspaceRoots(): Promise<string[]> {
  const selected = currentWorkspace();
  if (selected) return [selected.checkoutRoot];
  const config = await currentConfig();
  const roots = await Promise.all(
    (await configuredRoots()).map(realpathOrSelf),
  );
  const trustedRoots = await Promise.all(
    config.trustedRoots.map(realpathOrSelf),
  );
  if (
    config.version === 1 &&
    !config.safety.allowExternalRoots &&
    roots.some(
      (root) => !trustedRoots.some((trustedRoot) => within(trustedRoot, root)),
    )
  )
    throw new Error(
      "Configured workspace roots contain a root outside the trusted project boundary; set safety.allow_external_roots=true or AST_MCP_ALLOW_EXTERNAL_ROOTS=1 to opt in",
    );
  const primary = effectiveWorkspaceRoot(
    await realpathOrSelf(config.projectRoot),
    roots,
  );
  return [primary, ...roots.filter((root) => root !== primary)];
}

async function fileOperationRoots(): Promise<string[]> {
  const config = await currentConfig();
  const roots = await workspaceRoots();
  const policyRoots = (config.paths ?? []).map((rule) => rule.path);
  const combined = [...new Set([...roots, ...policyRoots])];
  if (currentWorkspace() || !config.safety.allowTempDirectory) return combined;
  const temporaryRoot = await realpathOrSelf(os.tmpdir());
  return combined.includes(temporaryRoot)
    ? combined
    : [...combined, temporaryRoot];
}

export async function primaryRoot(): Promise<string> {
  return (await workspaceRoots())[0] as string;
}

async function configuredRootForPath(
  filePath: string,
): Promise<string | undefined> {
  const canonicalTarget = canonicalizePathSync(filePath);
  return (await fileOperationRoots()).find((candidate) =>
    pathWithin(canonicalizePathSync(candidate), canonicalTarget),
  );
}

export async function intelligenceRoot(
  requestPaths: string[] = [],
): Promise<string> {
  const selected = currentWorkspace();
  if (selected) {
    const mismatched = requestPaths.filter(path.isAbsolute).some((item) => {
      const resolved = path.resolve(item);
      return (
        !within(selected.checkoutRoot, resolved) &&
        !within(selected.checkoutRoot, canonicalizePathSync(resolved))
      );
    });
    if (mismatched)
      throw Object.assign(
        new Error("Absolute paths must belong to the selected workspace"),
        {
          code: "workspace_mismatch",
          retryable: false,
        },
      );
    return selected.checkoutRoot;
  }
  const roots = await workspaceRoots();
  const matched = [
    ...new Set(
      requestPaths
        .filter((item) => path.isAbsolute(item))
        .map((item) => containingRoot(roots, path.resolve(item)))
        .filter((item): item is string => Boolean(item)),
    ),
  ];
  if (matched.length === 1) return matched[0] as string;
  if (roots.length > 1)
    throw Object.assign(
      new Error(
        "Relative paths require an explicit workspace when multiple roots are configured",
      ),
      {
        code: "workspace_ambiguous",
        retryable: true,
        suggestedNextCall: "workspace_open",
      },
    );
  return roots[0] as string;
}

export async function referenceRootForPath(
  filePath: string,
): Promise<string | undefined> {
  const candidates = await Promise.all(
    (await fileOperationRoots()).map(async (candidate) =>
      (await lstat(candidate).catch(() => undefined))?.isDirectory()
        ? candidate
        : undefined,
    ),
  );
  return candidates
    .filter((candidate): candidate is string => Boolean(candidate))
    .filter((candidate) => within(candidate, filePath))
    .sort((left, right) => right.length - left.length)[0];
}

export async function rootForPath(filePath: string): Promise<string> {
  const selected = currentWorkspace();
  if (!selected) return fileOperationRootForPath(filePath);
  if (within(selected.checkoutRoot, filePath)) return selected.checkoutRoot;
  throw Object.assign(
    new Error(`Path is outside the selected workspace: ${filePath}`),
    { code: "workspace_mismatch", retryable: false },
  );
}

export async function fileOperationRootForPath(
  filePath: string,
): Promise<string> {
  const root = await configuredRootForPath(filePath);
  if (root) return root;
  const config = await currentConfig();
  if (config.safety.filesystem === "unrestricted")
    return path.dirname(filePath);
  if (currentWorkspace())
    throw Object.assign(
      new Error(`Path is outside the selected workspace: ${filePath}`),
      {
        code: "workspace_mismatch",
        retryable: false,
      },
    );
  if ((await currentConfig()).safety.allowAnyPath)
    return path.dirname(filePath);
  throw new Error(
    `Path is outside configured file-operation roots: ${filePath}`,
  );
}

export async function assertSingleProjectRoot(
  filePaths: string[],
): Promise<void> {
  const selectedRoots = new Set(
    await Promise.all(filePaths.map((filePath) => rootForPath(filePath))),
  );
  if (selectedRoots.size > 1)
    throw Object.assign(
      new Error(
        "AST requests may not span project roots; issue one root-specific call per project",
      ),
      {
        code: "cross_root_ast_request",
        retryable: true,
        suggestedNextCall:
          "Split the request by project root; independent read-only calls may run in parallel",
      },
    );
}

export async function pathsShareRoot(
  first: string,
  second: string,
): Promise<boolean> {
  const config = await currentConfig();
  if (
    config.version === 2 ||
    config.safety.allowAnyPath ||
    config.safety.filesystem === "unrestricted"
  )
    return true;
  return (
    (await fileOperationRootForPath(first)) ===
    (await fileOperationRootForPath(second))
  );
}
async function canonicalCandidate(filePath: string, root: string) {
  const absolute = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(root, filePath);
  return path.join(
    await canonicalizePath(path.dirname(absolute)),
    path.basename(absolute),
  );
}

function assertWithinBoundary(
  target: string,
  roots: string[],
  allowAnyPath: boolean,
  message: string,
) {
  if (!allowAnyPath && !roots.some((root) => within(root, target)))
    throw Object.assign(new Error(message), {
      code: "path_denied",
      retryable: false,
    });
}

function enforcePolicy(
  config: Awaited<ReturnType<typeof currentConfig>>,
  decision: ReturnType<typeof evaluatePolicy>,
): void {
  if (config.version === 2 || config.paths?.length)
    assertPolicy(decision, config.generation);
}

async function resolvedSymlinkTarget(args: {
  allowAnyPath: boolean;
  boundary: string;
  config: Awaited<ReturnType<typeof currentConfig>>;
  filePath: string;
  linkDecision: ReturnType<typeof evaluatePolicy>;
  operation: PathOperation;
  resolved: string;
  roots: string[];
}): Promise<string> {
  if (!args.linkDecision.symlinks)
    throw new Error(
      `Symbolic-link targets are not permitted by the winning path rule: ${args.filePath}`,
    );
  const target = await realpath(args.resolved);
  assertPublicPath(target, args.roots);
  assertWithinBoundary(
    target,
    args.roots,
    args.allowAnyPath,
    `Symbolic-link target is outside ${args.boundary}: ${args.filePath}`,
  );
  const targetDecision = evaluatePolicy(args.config, target, args.operation);
  enforcePolicy(args.config, targetDecision);
  if (!targetDecision.symlinks)
    throw new Error(
      `Resolved symbolic-link target is not permitted by the winning path rule: ${target}`,
    );
  return target;
}

async function resolvePath(
  filePath: string,
  roots: string[],
  allowAnyPath: boolean,
  boundary: string,
  operation: PathOperation,
): Promise<string> {
  const config = await currentConfig();
  const selected = currentWorkspace();
  allowAnyPath ||= config.safety.filesystem === "unrestricted";
  if (!selected && !path.isAbsolute(filePath) && roots.length > 1)
    throw Object.assign(
      new Error(
        "Relative paths require an explicit workspace when multiple roots are configured",
      ),
      {
        code: "workspace_ambiguous",
        retryable: true,
        suggestedNextCall: "workspace_open",
      },
    );
  const base = selected?.checkoutRoot ?? (roots[0] as string);
  assertPublicPath(path.resolve(base, filePath), roots);
  const resolved = await canonicalCandidate(filePath, base);
  const nested = await currentWorkspaceWorktreeFilter();
  const assertCheckout = (candidate: string) => {
    if (nested?.(candidate))
      throw Object.assign(
        new Error("Path belongs to another linked checkout"),
        {
          code: "workspace_mismatch",
          retryable: false,
        },
      );
  };
  assertCheckout(resolved);
  assertPublicPath(resolved, roots);
  assertWithinBoundary(
    resolved,
    roots,
    allowAnyPath,
    `Path is outside ${boundary}: ${filePath}`,
  );
  const linkDecision = evaluatePolicy(config, resolved, operation);
  enforcePolicy(config, linkDecision);
  const metadata = await lstat(resolved).catch(() => undefined);
  if (!metadata?.isSymbolicLink()) {
    if (process.platform !== "win32" || !metadata) return resolved;
    const canonical = await realpath(resolved);
    assertCheckout(canonical);
    assertPublicPath(canonical, roots);
    assertWithinBoundary(
      canonical,
      roots,
      allowAnyPath,
      `Path is outside ${boundary}: ${filePath}`,
    );
    enforcePolicy(config, evaluatePolicy(config, canonical, operation));
    return canonical;
  }
  const target = await resolvedSymlinkTarget({
    allowAnyPath,
    boundary,
    config,
    filePath,
    linkDecision,
    operation,
    resolved,
    roots,
  });
  assertCheckout(target);
  return target;
}

export async function resolveWritablePath(
  filePath: string,
  operation: PathOperation = "write",
): Promise<string> {
  if (operation !== "read") assertWorkspaceWritable();
  const config = await currentConfig();
  return resolvePath(
    filePath,
    await fileOperationRoots(),
    config.safety.allowAnyPath && !currentWorkspace(),
    "configured file-operation roots and paths rules",
    operation,
  );
}

export async function resolveIntelligencePath(
  filePath: string,
): Promise<string> {
  const config = await currentConfig();
  const workspace = currentWorkspace();
  return withResolvedConfig(
    {
      ...config,
      safety: { ...config.safety, filesystem: "restricted" },
    },
    async () =>
      resolvePath(
        filePath,
        workspace ? [workspace.checkoutRoot] : await fileOperationRoots(),
        false,
        "configured intelligence workspace and paths roots",
        "read",
      ),
  );
}

export async function resolveWorkspacePath(filePath: string): Promise<string> {
  return resolvePath(
    filePath,
    await fileOperationRoots(),
    false,
    "configured workspace and paths roots",
    "read",
  );
}
export async function rootsForDisplay(): Promise<string[]> {
  return configuredRoots();
}
