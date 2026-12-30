import { Database } from "bun:sqlite";
import { opendir } from "node:fs/promises";
import path from "node:path";

import { debugAliasClassifier, debugRoots } from "./debug-path";
import { nestedWorktreeFilter } from "./git-worktrees";
import { pathWithin } from "./path-utils";

export const REFERENCE_TOTAL_SOURCE_BYTES = 256 * 1024 * 1024;
export type ReferenceStage =
  | "inventory"
  | "input"
  | "parse"
  | "deadline"
  | "recheck";

export function classifyReferenceFailure(
  stage: ReferenceStage,
  seen: number,
  sourceBytes: number,
): Record<string, string | number> {
  return {
    stage,
    candidates: seen,
    sourceBytes,
    sourceByteLimit: REFERENCE_TOTAL_SOURCE_BYTES,
  };
}

export async function* walkReferenceInventory(
  root: string,
  signal: AbortSignal,
): AsyncGenerator<string> {
  signal.throwIfAborted();
  const nested = await nestedWorktreeFilter(root);
  const reserved = debugRoots();
  const debugAlias = debugAliasClassifier();

  async function* visit(directory: string): AsyncGenerator<string> {
    signal.throwIfAborted();
    if (reserved.some((base) => pathWithin(base, directory))) return;
    // The directory iterator closes its handle on completion, throw or return.
    for await (const entry of await opendir(directory)) {
      signal.throwIfAborted();
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!nested(candidate)) yield* visit(candidate);
      } else if (entry.isFile()) {
        const identity = debugAlias?.(candidate);
        if (identity === "unknown")
          throw new Error(
            "Reference inventory could not verify a private storage alias",
          );
        if (identity !== "private") yield candidate;
      }
    }
    signal.throwIfAborted();
  }

  yield* visit(root);
}

interface Fingerprint {
  fingerprint: string;
  digest: string;
  matches: string;
  epoch: number;
}

/**
 * SQLite owns the private temporary file and deletes it on connection close.
 * Only eligible paths, fingerprints and matching batch targets survive parsing.
 * The temporary pager spills beyond its cache; no source or AST is retained.
 */
export function createReferenceIndex() {
  const db = new Database(":memory:");
  try {
    db.exec(`
      PRAGMA temp_store = FILE;
      PRAGMA temp.cache_size = -2048;
      PRAGMA temp.cache_spill = 512;
      CREATE TEMP TABLE inventory (
        candidate TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        digest TEXT NOT NULL,
        matches TEXT NOT NULL,
        epoch INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
    const lookup = db.query<Fingerprint, [string]>(
      "SELECT fingerprint, digest, matches, epoch FROM inventory WHERE candidate = ?",
    );
    const insert = db.query(
      "INSERT OR REPLACE INTO inventory VALUES (?, ?, ?, ?, ?)",
    );
    const touch = db.query(
      "UPDATE inventory SET epoch = ? WHERE candidate = ?",
    );
    const missing = db.query<{ candidate: string }, [number]>(
      "SELECT candidate FROM inventory WHERE epoch <> ?",
    );
    const discard = db.query("DELETE FROM inventory WHERE epoch <> ?");
    return {
      get: (candidate: string) => lookup.get(candidate),
      put(
        candidate: string,
        fingerprint: string,
        digest: string,
        matches: string[],
        epoch: number,
      ) {
        insert.run(
          candidate,
          fingerprint,
          digest,
          JSON.stringify(matches),
          epoch,
        );
      },
      mark(candidate: string, epoch: number) {
        touch.run(epoch, candidate);
      },
      missing: (epoch: number) => missing.iterate(epoch),
      discardMissing(epoch: number) {
        discard.run(epoch);
      },
      [Symbol.dispose]() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
