import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";

import { createDeadline } from "./deadline";

export interface FileSnapshot {
  content: Buffer;
  dev: number;
  ino: number;
  gid: number;
  mode: number;
  sha256: string;
  uid: number;
}

export const FILE_SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024;
const CHUNK_SIZE = 1024 * 1024;

export function tooLarge(filePath: string, maxBytes: number): Error {
  return Object.assign(
    new Error(
      `File exceeds the ${maxBytes}-byte patch/write input limit: ${filePath}`,
    ),
    { code: "file_too_large", retryable: false },
  );
}

export async function readFileSnapshot(
  filePath: string,
  signal?: AbortSignal,
  maxBytes: number = FILE_SNAPSHOT_MAX_BYTES,
): Promise<FileSnapshot> {
  return capture(filePath, signal, maxBytes, true);
}

export async function inspectFileSnapshot(
  filePath: string,
  signal?: AbortSignal,
  maxBytes = FILE_SNAPSHOT_MAX_BYTES,
): Promise<Omit<FileSnapshot, "content">> {
  return capture(filePath, signal, maxBytes, false);
}

async function capture(
  filePath: string,
  signal: AbortSignal | undefined,
  maxBytes: number,
  materialize: boolean,
) {
  using deadline = createDeadline(30_000, signal);
  const readSignal = deadline.signal;
  readSignal.throwIfAborted();
  const handle = await open(
    filePath,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    readSignal.throwIfAborted();
    const metadata = await handle.stat();
    if (!metadata.isFile())
      throw Object.assign(
        new Error(`Snapshot requires a regular file: ${filePath}`),
        { code: "file_not_regular", retryable: false },
      );
    if (metadata.size > maxBytes) throw tooLarge(filePath, maxBytes);
    const hash = createHash("sha256");
    const content = Buffer.allocUnsafe(materialize ? metadata.size : 0);
    const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
    let total = 0;
    for (;;) {
      readSignal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > maxBytes) throw tooLarge(filePath, maxBytes);
      if (total > metadata.size)
        throw Object.assign(new Error("File changed during capture"), {
          code: "stale_or_missing_hash",
          retryable: true,
        });
      hash.update(buffer.subarray(0, bytesRead));
      if (materialize) buffer.copy(content, total - bytesRead, 0, bytesRead);
    }
    readSignal.throwIfAborted();
    if (total !== metadata.size)
      throw Object.assign(new Error("File changed during capture"), {
        code: "stale_or_missing_hash",
        retryable: true,
      });
    return {
      content,
      dev: metadata.dev,
      ino: metadata.ino,
      gid: metadata.gid,
      mode: metadata.mode,
      sha256: hash.digest("hex"),
      uid: metadata.uid,
    };
  } finally {
    await handle.close();
  }
}
