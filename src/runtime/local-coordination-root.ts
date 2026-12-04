import {
  execFile,
  type ExecFileOptionsWithStringEncoding,
} from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import {
  macPathHasNoAcl,
  macVolumeEnforcesOwnership,
} from "./mac-file-access.ts";

type NativeDirectoryCommand = (
  file: string,
  args: string[],
  options: ExecFileOptionsWithStringEncoding,
) => Promise<{ stdout: string }>;

const execute = promisify(execFile);

/** Resolve shared coordination from the native account, independent of host TMPDIR. */
export async function localCoordinationRoot(
  platform = process.platform,
  run: NativeDirectoryCommand = execute,
): Promise<string> {
  if (platform !== "darwin") return "/tmp";
  let directory: string | undefined;
  try {
    const { stdout } = await run("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
      env: {},
      encoding: "utf8",
      maxBuffer: 4096,
      timeout: 5_000,
    });
    directory = stdout.trim();
    if (!path.isAbsolute(directory))
      throw new Error("Native temporary directory is not absolute");
    const canonical = await realpath(directory);
    const metadata = await lstat(canonical);
    if (
      !metadata.isDirectory() ||
      metadata.uid !== process.geteuid!() ||
      (metadata.mode & 0o777) !== 0o700 ||
      !macPathHasNoAcl(canonical) ||
      !macVolumeEnforcesOwnership(canonical)
    )
      throw new Error("Native temporary directory is not private");
    return canonical;
  } catch (cause) {
    throw Object.assign(
      new Error(
        "Cannot resolve private coordination storage; restore the native account temporary directory and restart AST-MCP",
        { cause },
      ),
      {
        code: "coordination_store_unavailable",
        retryable: false,
        details: {
          path: directory ?? "/usr/bin/getconf DARWIN_USER_TEMP_DIR",
          cause: cause instanceof Error ? cause.message : String(cause),
        },
      },
    );
  }
}
