import { lstatSync, opendirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { canonicalizePathSync, pathWithin } from "./path-utils";

export interface DebugLocation {
  home?: string;
  env?: NodeJS.ProcessEnv;
}

export function debugDirectory({
  home = os.homedir(),
  env = process.env,
}: DebugLocation = {}) {
  const state =
    process.platform === "win32"
      ? env.LOCALAPPDATA
      : env.XDG_STATE_HOME || (home && path.join(home, ".local", "state"));
  if (!state || !path.isAbsolute(state)) return undefined;
  return path.join(state, "ast-mcp", "logs");
}

// Reserve both names even without --debug: a different server can own the file.
export function debugRoots() {
  const directory = debugDirectory();
  if (!directory) return [];
  const canonical = path.join(
    canonicalizePathSync(path.dirname(directory)),
    "logs",
  );
  return canonical === directory ? [directory] : [directory, canonical];
}

// realpath resolves symbolic links but cannot disambiguate hard links.
// Only multiply linked files need the bounded identity comparison.
type DebugAlias = "public" | "private" | "unknown";

function segmentIdentity(target: string, directory: string): DebugAlias {
  try {
    const file = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (!file?.isFile() || file.nlink < 2n) return "public";
    const entries = opendirSync(directory);
    try {
      for (let i = 0; i < 1024; i++) {
        const entry = entries.readSync();
        if (!entry) return "public";
        if (!entry.name.endsWith(".ndjson")) continue;
        const other = lstatSync(path.join(directory, entry.name), {
          bigint: true,
          throwIfNoEntry: false,
        });
        if (other?.dev === file.dev && other.ino === file.ino) return "private";
      }
      return "unknown";
    } finally {
      entries.closeSync();
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "public"
      : "unknown";
  }
}

// Capture the storage root once per inventory, not once per source file.
export function debugAliasClassifier(directory = debugDirectory()) {
  if (!directory) return undefined;
  try {
    if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory())
      return undefined;
  } catch {
    // Keep single-link files accessible. A hard link still needs an identity check.
  }
  const root = canonicalizePathSync(directory);
  return (target: string) => {
    const canonical = canonicalizePathSync(target);
    return pathWithin(root, canonical)
      ? "private"
      : segmentIdentity(canonical, directory);
  };
}

// Access and indexing must not expose an unverified alias. Destructive scans
// use the classifier directly: an unknown identity cannot prove absence.
export function debugAliasFilter(directory = debugDirectory()) {
  const classify = debugAliasClassifier(directory);
  return classify && ((target: string) => classify(target) !== "public");
}

export function privateDebugPath(target: string) {
  const directory = debugDirectory();
  return (
    directory !== undefined &&
    (pathWithin(directory, path.resolve(target)) ||
      debugAliasFilter(directory)?.(target) === true)
  );
}
