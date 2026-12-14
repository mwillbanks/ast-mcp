import { constants } from "node:fs";
import { open } from "node:fs/promises";

import { createDeadline } from "./deadline";
import { sha256 } from "./hash";

export interface FileSnapshot {
  content: Buffer;
  gid: number;
  mode: number;
  sha256: string;
  uid: number;
}

export const FILE_SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024;
const CHUNK_SIZE = 1024 * 1024;

function tooLarge(filePath: string, maxBytes: number): Error {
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
  using deadline = createDeadline(30_000, signal);
  const readSignal = deadline.signal;
  readSignal.throwIfAborted();
  const handle = await open(
    filePath,
    constants.O_RDONLY | constants.O_NONBLOCK,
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
    const chunks: Buffer[] = [];
    const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
    let total = 0;
    for (;;) {
      readSignal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > maxBytes) throw tooLarge(filePath, maxBytes);
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    readSignal.throwIfAborted();
    const content = Buffer.concat(chunks, total);
    return {
      content,
      gid: metadata.gid,
      mode: metadata.mode,
      sha256: sha256(content),
      uid: metadata.uid,
    };
  } finally {
    await handle.close();
  }
}
