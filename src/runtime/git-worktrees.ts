import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { pathWithin } from "./path-utils.ts";

const cache = new Map<string, { fingerprint: string; paths: string[] }>();

export function clearGitWorktreeCache(): void {
  cache.clear();
}

async function gitEntry(
  start: string,
): Promise<{ gitPath: string; workTree: string } | undefined> {
  let current = path.resolve(start);
  while (true) {
    const gitPath = path.join(current, ".git");
    const metadata = await lstat(gitPath).catch(() => undefined);
    if (metadata?.isDirectory() || metadata?.isFile())
      return { gitPath, workTree: current };
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function resolvePointer(baseDir: string, pointer: string): string {
  return path.isAbsolute(pointer)
    ? path.resolve(pointer)
    : path.resolve(baseDir, pointer);
}

function gitDirPointer(source: string, gitPath: string): string | undefined {
  const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(source);
  const value = match?.[1]?.trim();
  return value ? resolvePointer(path.dirname(gitPath), value) : undefined;
}

async function resolveGitDir(gitPath: string): Promise<string | undefined> {
  const metadata = await lstat(gitPath).catch(() => undefined);
  if (!metadata) return undefined;
  if (metadata.isDirectory()) return gitPath;
  if (!metadata.isFile()) return undefined;
  const source = await Bun.file(gitPath)
    .text()
    .catch(() => undefined);
  return source ? gitDirPointer(source, gitPath) : undefined;
}

async function commonGitDir(gitDir: string): Promise<string> {
  const source = await Bun.file(path.join(gitDir, "commondir"))
    .text()
    .catch(() => undefined);
  const value = source?.trim();
  if (!value) return gitDir;
  return path.isAbsolute(value)
    ? path.resolve(value)
    : path.resolve(gitDir, value);
}

function mainWorkTree(commonDir: string, discoveredWorkTree: string): string {
  return path.basename(commonDir) === ".git"
    ? path.dirname(commonDir)
    : discoveredWorkTree;
}

async function gitDirBelongsTo(
  gitDir: string,
  gitPath: string,
): Promise<boolean> {
  const metadata = await lstat(gitPath).catch(() => undefined);
  if (metadata?.isDirectory()) return sameResolvedPath(gitDir, gitPath);
  if (!metadata?.isFile()) return false;
  const pointer = await Bun.file(path.join(gitDir, "gitdir"))
    .text()
    .catch(() => undefined);
  if (!pointer?.trim()) return false;
  return sameResolvedPath(resolvePointer(gitDir, pointer.trim()), gitPath);
}

async function sameResolvedPath(left: string, right: string): Promise<boolean> {
  const [canonicalLeft, canonicalRight] = await Promise.all([
    realpath(left).catch(() => path.resolve(left)),
    realpath(right).catch(() => path.resolve(right)),
  ]);
  return canonicalLeft === canonicalRight;
}

async function worktreeGitFile(
  gitdirFile: string,
): Promise<string | undefined> {
  const source = await Bun.file(gitdirFile)
    .text()
    .catch(() => undefined);
  const pointer = source?.trim();
  if (!pointer) return undefined;
  const gitFile = resolvePointer(path.dirname(gitdirFile), pointer);
  if (path.basename(gitFile) !== ".git") return undefined;
  const gitMetadata = await lstat(gitFile).catch(() => undefined);
  return gitMetadata?.isFile() ? gitFile : undefined;
}

async function worktreeFromGitdirFile(
  gitdirFile: string,
  commonDir: string,
): Promise<string | undefined> {
  const gitFile = await worktreeGitFile(gitdirFile);
  if (!gitFile) return undefined;
  const expectedGitDir = path.dirname(gitdirFile);
  const back = gitDirPointer(
    (await Bun.file(gitFile)
      .text()
      .catch(() => undefined)) ?? "",
    gitFile,
  );
  if (!back || !(await sameResolvedPath(back, expectedGitDir)))
    return undefined;
  if (!(await sameResolvedPath(await commonGitDir(expectedGitDir), commonDir)))
    return undefined;
  const metadata = await stat(path.dirname(gitFile)).catch(() => undefined);
  return metadata?.isDirectory() ? path.dirname(gitFile) : undefined;
}

async function linkedFromGitdirFiles(commonDir: string): Promise<string[]> {
  const worktreesDir = path.join(commonDir, "worktrees");
  const entries = await readdir(worktreesDir, { withFileTypes: true }).catch(
    () => [],
  );
  const paths: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const workTree = await worktreeFromGitdirFile(
      path.join(worktreesDir, entry.name, "gitdir"),
      commonDir,
    );
    if (workTree) paths.push(workTree);
  }
  return paths;
}

async function cacheFingerprint(commonDir: string): Promise<string> {
  const gitStat = await stat(commonDir).catch(() => undefined);
  const worktreesDir = path.join(commonDir, "worktrees");
  const worktreesStat = await stat(worktreesDir).catch(() => undefined);
  const names = await readdir(worktreesDir).catch(() => []);
  const gitdirStats = await Promise.all(
    names.map(async (name) => {
      const metadata = await stat(
        path.join(worktreesDir, name, "gitdir"),
      ).catch(() => undefined);
      return `${name}:${metadata?.mtimeMs ?? 0}`;
    }),
  );
  gitdirStats.sort();
  return `${gitStat?.mtimeMs ?? 0}:${worktreesStat?.mtimeMs ?? 0}:${gitdirStats.join(",")}`;
}

async function uniqueCanonical(paths: string[]): Promise<string[]> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of paths) {
    const canonical = await realpath(item).catch(() => path.resolve(item));
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    unique.push(canonical);
  }
  return unique;
}

export async function linkedWorktrees(root: string): Promise<string[]> {
  const entry = await gitEntry(root);
  if (!entry) return [];
  const gitDir = await resolveGitDir(entry.gitPath);
  if (!gitDir || !(await gitDirBelongsTo(gitDir, entry.gitPath))) return [];
  const commonDir = await commonGitDir(gitDir);
  const common = await stat(commonDir).catch(() => undefined);
  if (!common?.isDirectory()) return uniqueCanonical([entry.workTree]);
  const fingerprint = await cacheFingerprint(commonDir);
  const cached = cache.get(commonDir);
  if (cached?.fingerprint === fingerprint) return cached.paths;
  const paths = await uniqueCanonical([
    mainWorkTree(commonDir, entry.workTree),
    ...(await linkedFromGitdirFiles(commonDir)),
  ]);
  cache.set(commonDir, { fingerprint, paths });
  return paths;
}

/** Match another registered checkout nested inside the selected checkout. */
export async function nestedWorktreeFilter(checkoutRoot: string) {
  const nested = (await linkedWorktrees(checkoutRoot)).filter(
    (root) => root !== checkoutRoot && pathWithin(checkoutRoot, root),
  );
  return (candidate: string) => {
    const absolute = path.resolve(checkoutRoot, candidate);
    return nested.some((root) => pathWithin(root, absolute));
  };
}
