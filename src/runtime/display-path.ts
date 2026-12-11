import path from "node:path";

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
