import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { withConfig } from "../../src/config";
import { ParserWorkerPool } from "../../src/intelligence/parser/index.ts";
import { deleteFilesSafely } from "../../src/runtime/file-delete";
import { sha256 } from "../../src/runtime/hash";
import * as mutationLocks from "../../src/runtime/locks";
import { withFileLock } from "../../src/runtime/locks";
import { createMockTime } from "../support/mock-time";

let root = "";

afterEach(async () => {
  delete process.env.AST_MCP_ROOTS;
  delete process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS;
  if (root) await rm(root, { force: true, recursive: true });
  root = "";
});

async function temporaryRoot() {
  root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-delete-"));
  await writeFile(path.join(root, "ast-mcp.toml"), "version = 1\n");
  process.env.AST_MCP_ROOTS = root;
  process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS = "1";
  return root;
}

test("file_delete verifies hashes and cleans empty ancestors", async () => {
  const folder = await temporaryRoot();
  const filePath = path.join(folder, "nested", "deeper", "note.txt");
  const content = "delete me\n";
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content);

  const result = await deleteFilesSafely({
    [filePath]: { expectedSha256: sha256(content) },
  });

  expect(
    await readFile(filePath, "utf8").catch(() => undefined),
  ).toBeUndefined();
  expect(result.removedDirectories).toEqual([
    path.join(await realpath(folder), "nested"),
    path.join(await realpath(folder), "nested", "deeper"),
  ]);
});

test("file_delete cleans empty directories beginning with two dots", async () => {
  const folder = await temporaryRoot();
  const filePath = path.join(folder, "..cache", "deeper", "note.txt");
  const content = "delete me\n";
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content);

  const result = await deleteFilesSafely({
    [filePath]: { expectedSha256: sha256(content) },
  });

  expect(result.removedDirectories).toEqual([
    path.join(await realpath(folder), "..cache"),
    path.join(await realpath(folder), "..cache", "deeper"),
  ]);
});

test("file_delete keeps completed deletion successful when cleanup races", async () => {
  const folder = await temporaryRoot();
  const filePath = path.join(folder, "nested", "note.txt");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, "delete me\n");
  const cleanupRace = Object.assign(new Error("directory became non-empty"), {
    code: "ENOTEMPTY",
  });
  const actualRmdir = fsPromises.rmdir;
  const cleanupDirectory = await realpath(path.dirname(filePath));
  const rmdir = spyOn(fsPromises, "rmdir").mockImplementation(
    async (directory) => {
      if (String(directory) === cleanupDirectory) throw cleanupRace;
      return actualRmdir(directory);
    },
  );
  try {
    const result = await deleteFilesSafely({
      [filePath]: { expectedSha256: sha256("delete me\n") },
    });
    expect(await Bun.file(filePath).exists()).toBeFalse();
    expect(result.removedDirectories).toEqual([]);
  } finally {
    rmdir.mockRestore();
  }
});

test("file_delete cancels while waiting for a held mutation lease", async () => {
  const folder = await temporaryRoot();
  const filePath = path.join(folder, "contended.txt");
  const content = "preserved\n";
  await writeFile(filePath, content);
  const canonical = await realpath(filePath);
  let release!: () => void;
  let acquired!: () => void;
  const held = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const releaseHolder = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = withFileLock(canonical, async () => {
    acquired();
    await releaseHolder;
  });
  await held;
  const controller = new AbortController();
  const waiting = Promise.withResolvers<void>();
  const originalLocks = mutationLocks.withFileLocks;
  const locks = spyOn(mutationLocks, "withFileLocks").mockImplementation(((
    ...args: Parameters<typeof originalLocks>
  ) => {
    const pending = originalLocks(...args);
    if (args[2]?.signal === controller.signal) {
      expect(args[0]).toEqual([canonical]);
      // The real queue registers its cancellation listener before returning.
      waiting.resolve();
    }
    return pending;
  }) as typeof originalLocks);
  const deletion = deleteFilesSafely(
    { [filePath]: { expectedSha256: sha256(content) } },
    controller.signal,
  );
  try {
    await waiting.promise;
    controller.abort();
    await expect(deletion).rejects.toMatchObject({ code: "lock_aborted" });
    expect(await readFile(filePath, "utf8")).toBe(content);
  } finally {
    release();
    await holder;
    await deletion.catch(() => undefined);
    locks.mockRestore();
  }
});

test("file_delete reports committed deletion when cleanup lease remains held", async () => {
  const time = createMockTime();
  const folder = await temporaryRoot();
  const canonical = await realpath(folder);
  const filePath = path.join(folder, "nested", "note.txt");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, "delete me\n");
  let release!: () => void;
  let acquired!: () => void;
  const held = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const releaseHolder = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = withFileLock(
    path.join(canonical, ".ast-mcp-directory-cleanup"),
    async () => {
      acquired();
      await releaseHolder;
    },
  );
  await held;
  const enteredCleanup = Promise.withResolvers<void>();
  const acquire = mutationLocks.withFileLocks;
  const observe = spyOn(mutationLocks, "withFileLocks").mockImplementation(((
    ...args: Parameters<typeof acquire>
  ) => {
    const pending = acquire(...args);
    if (args[0].some((file) => file.endsWith(".ast-mcp-directory-cleanup")))
      enteredCleanup.resolve();
    return pending;
  }) as typeof acquire);
  try {
    const deletion = deleteFilesSafely({
      [filePath]: { expectedSha256: sha256("delete me\n") },
    });
    await enteredCleanup.promise;
    expect(await Bun.file(filePath).exists()).toBeFalse();
    await time.advanceBy(1000);
    const result = await deletion;
    expect(result.cleanup).toEqual({
      status: "deferred",
      code: "lock_deadline",
    });
    expect(result.removedDirectories).toEqual([]);
    expect(await Bun.file(filePath).exists()).toBeFalse();
    expect(await fsPromises.stat(path.dirname(filePath))).toBeDefined();
  } finally {
    observe.mockRestore();
    release();
    await holder;
  }
});

test("file_delete reports cleanup errors after successful target deletion", async () => {
  const folder = await temporaryRoot();
  for (const code of ["EACCES", "EPERM", "lock_fenced", "unexpected_failure"]) {
    const filePath = path.join(folder, code, "note.txt");
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, "delete me\n");
    const cleanupError = Object.assign(new Error("private cleanup path"), {
      code,
    });
    const actualRmdir = fsPromises.rmdir;
    const cleanupDirectory = await realpath(path.dirname(filePath));
    const rmdir = spyOn(fsPromises, "rmdir").mockImplementation(
      async (directory) => {
        if (String(directory) === cleanupDirectory) throw cleanupError;
        return actualRmdir(directory);
      },
    );
    try {
      const result = await deleteFilesSafely({
        [filePath]: { expectedSha256: sha256("delete me\n") },
      });
      expect(result.cleanup).toEqual({
        status: "failed",
        code: code === "unexpected_failure" ? "cleanup_failed" : code,
      });
      expect(result.removedDirectories).toEqual([]);
      expect(await Bun.file(filePath).exists()).toBeFalse();
      expect(JSON.stringify(result)).not.toContain("private cleanup path");
    } finally {
      rmdir.mockRestore();
    }
  }
});

test("file_delete rejects stale hashes without deleting the target", async () => {
  const folder = await temporaryRoot();
  const filePath = path.join(folder, "note.txt");
  await writeFile(filePath, "current\n");

  await expect(
    deleteFilesSafely({ [filePath]: { expectedSha256: sha256("stale\n") } }),
  ).rejects.toThrow("Stale file context");
  expect(await readFile(filePath, "utf8")).toBe("current\n");
});

test("file_delete verifies byte-accurate hashes for cache artifacts", async () => {
  const folder = await temporaryRoot();
  const chunks = path.join(folder, ".ast-mcp", "intelligence", "chunks.bin");
  const embeddings = path.join(
    folder,
    ".ast-mcp",
    "intelligence",
    "embeddings.bin",
  );
  const chunkContent = new Uint8Array([0, 255, 254, 1, 128]);
  const embeddingContent = new Uint8Array([255, 0, 129, 2]);
  await mkdir(path.dirname(chunks), { recursive: true });
  await writeFile(chunks, chunkContent);
  await writeFile(embeddings, embeddingContent);

  await deleteFilesSafely({
    [chunks]: { expectedSha256: sha256(chunkContent) },
    [embeddings]: { expectedSha256: sha256(embeddingContent) },
  });

  expect(await readFile(chunks).catch(() => undefined)).toBeUndefined();
  expect(await readFile(embeddings).catch(() => undefined)).toBeUndefined();
});

// Builds a tree whose scannable .ts source exceeds the old 16 MiB cap:
// 280 files of ~64 KiB valid TS each (~17.6 MiB total).
async function largeSourceTree(folder: string, withImporter: boolean) {
  const targetContent = "export const target = 1;\n";
  const target = path.join(folder, "target.ts");
  await writeFile(target, targetContent);
  const filler = "x".repeat(64 * 1024);
  let totalBytes = 0;
  for (let index = 0; index < 280; index += 1) {
    const content = `export const filler${index} = "${filler}";\n`;
    totalBytes += Buffer.byteLength(content);
    await writeFile(path.join(folder, `filler-${index}.ts`), content);
  }
  if (withImporter) {
    const importerContent =
      'import { target } from "./target";\nexport const seen = target;\n';
    totalBytes += Buffer.byteLength(importerContent);
    await writeFile(path.join(folder, "importer.ts"), importerContent);
  }
  expect(totalBytes).toBeGreaterThan(16 * 1024 * 1024);
  return { target, targetContent, totalBytes };
}

test("file_delete verifies references over more than 16 MiB of source", async () => {
  const folder = await temporaryRoot();
  const { target, targetContent } = await largeSourceTree(folder, false);
  const result = await deleteFilesSafely({
    [target]: { expectedSha256: sha256(targetContent) },
  });
  expect(await Bun.file(target).exists()).toBeFalse();
  expect(Object.values(result.files)[0]).toMatchObject({ deleted: true });
}, 60_000);

test("file_delete still blocks a referenced target over more than 16 MiB of source", async () => {
  const folder = await temporaryRoot();
  const { target, targetContent } = await largeSourceTree(folder, true);
  await expect(
    deleteFilesSafely({
      [target]: { expectedSha256: sha256(targetContent) },
    }),
  ).rejects.toThrow("referenced by importer.ts");
  expect(await readFile(target, "utf8")).toBe(targetContent);
}, 60_000);

test("file_delete rechecks candidates changed after the scan and deletes nothing", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const importer = path.join(folder, "importer.ts");
  const sourceContent = "export const source = 1;\n";
  await writeFile(source, sourceContent);
  await writeFile(importer, "export const seen = 1;\n");

  // Mutate the importer after its scan, just before lock acquisition: the
  // recheck under lock must see the new import and fail closed.
  const originalLocks = mutationLocks.withFileLocks;
  let mutated = false;
  const locks = spyOn(mutationLocks, "withFileLocks").mockImplementation(((
    ...args: Parameters<typeof originalLocks>
  ) => {
    if (!mutated) {
      mutated = true;
      return (async () => {
        await writeFile(
          importer,
          'import { source } from "./source";\nconsole.log(source);\n',
        );
        const later = new Date("2035-01-01T00:00:00.000Z");
        await utimes(importer, later, later);
        return originalLocks(...args);
      })();
    }
    return originalLocks(...args);
  }) as typeof originalLocks);
  try {
    await expect(
      deleteFilesSafely({
        [source]: { expectedSha256: sha256(sourceContent) },
      }),
    ).rejects.toMatchObject({
      code: "reference_verification_failed",
      retryable: false,
    });
    expect(await readFile(source, "utf8")).toBe(sourceContent);
  } finally {
    locks.mockRestore();
  }
});

test("file_delete marks invalid scanned source as non-retryable", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const sourceContent = "export const source = 1;\n";
  await writeFile(source, sourceContent);
  await writeFile(path.join(folder, "broken.ts"), "export const = ;\n");
  await expect(
    deleteFilesSafely({
      [source]: { expectedSha256: sha256(sourceContent) },
    }),
  ).rejects.toMatchObject({
    code: "reference_verification_failed",
    retryable: false,
  });
  expect(await readFile(source, "utf8")).toBe(sourceContent);
});

// Runs `action` after the scan completes, just before the first lock
// acquisition, so the under-lock recheck must observe it.
async function mutateBeforeFirstLock(action: () => Promise<void>) {
  const originalLocks = mutationLocks.withFileLocks;
  let mutated = false;
  const locks = spyOn(mutationLocks, "withFileLocks").mockImplementation(((
    ...args: Parameters<typeof originalLocks>
  ) => {
    if (!mutated) {
      mutated = true;
      return (async () => {
        await action();
        return originalLocks(...args);
      })();
    }
    return originalLocks(...args);
  }) as typeof originalLocks);
  return () => locks.mockRestore();
}

test("file_delete marks invalid UTF-8 scanned source as non-retryable", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const sourceContent = "export const source = 1;\n";
  await writeFile(source, sourceContent);
  await writeFile(
    path.join(folder, "bytes.ts"),
    new Uint8Array([0xff, 0xfe, 0xfd, 0x00]),
  );
  await expect(
    deleteFilesSafely({
      [source]: { expectedSha256: sha256(sourceContent) },
    }),
  ).rejects.toMatchObject({
    code: "reference_verification_failed",
    retryable: false,
  });
  expect(await readFile(source, "utf8")).toBe(sourceContent);
});

test("file_delete rechecks importer files created after the scan and deletes nothing", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const sourceContent = "export const source = 1;\n";
  await writeFile(source, sourceContent);
  await writeFile(path.join(folder, "importer.ts"), "export const seen = 1;\n");
  const restore = await mutateBeforeFirstLock(async () => {
    await writeFile(
      path.join(folder, "brand-new.ts"),
      'import { source } from "./source";\nconsole.log(source);\n',
    );
  });
  try {
    await expect(
      deleteFilesSafely({
        [source]: { expectedSha256: sha256(sourceContent) },
      }),
    ).rejects.toMatchObject({
      code: "reference_verification_failed",
      retryable: false,
    });
    expect(await readFile(source, "utf8")).toBe(sourceContent);
  } finally {
    restore();
  }
});

test("file_delete deletes when a file created after the scan does not reference the target", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const sourceContent = "export const source = 1;\n";
  await writeFile(source, sourceContent);
  await writeFile(path.join(folder, "importer.ts"), "export const seen = 1;\n");
  const restore = await mutateBeforeFirstLock(async () => {
    await writeFile(
      path.join(folder, "brand-new.ts"),
      "export const innocent = 1;\n",
    );
  });
  try {
    await deleteFilesSafely({
      [source]: { expectedSha256: sha256(sourceContent) },
    });
    expect(await Bun.file(source).exists()).toBeFalse();
  } finally {
    restore();
  }
});

test("file_delete rechecks candidates rewritten with their mtime restored", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const importer = path.join(folder, "importer.ts");
  const sourceContent = "export const source = 1;\n";
  const rewrite = 'import { source } from "./source";\nconsole.log(source);\n';
  // Pad the scanned content to the rewrite's exact byte length, so size
  // cannot expose the rewrite: only ctime differs once mtime is restored.
  const scanned = `export const seen = 1; //${"x".repeat(
    Buffer.byteLength(rewrite) -
      Buffer.byteLength("export const seen = 1; //\n"),
  )}\n`;
  expect(Buffer.byteLength(scanned)).toBe(Buffer.byteLength(rewrite));
  await writeFile(source, sourceContent);
  await writeFile(importer, scanned);
  // Whole-second mtime round-trips exactly, so restoring it after the
  // rewrite reproduces the scanned mtimeMs bit-for-bit.
  const fixedTime = new Date("2020-01-01T00:00:00.000Z");
  await utimes(importer, fixedTime, fixedTime);
  const before = await stat(importer);
  expect(before.mtimeMs).toBe(fixedTime.getTime());
  const restore = await mutateBeforeFirstLock(async () => {
    await writeFile(importer, rewrite);
    // Same mtime (and size) as scanned: only ctime can expose the rewrite.
    await utimes(importer, fixedTime, fixedTime);
    const after = await stat(importer);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ctimeMs).not.toBe(before.ctimeMs);
  });
  try {
    await expect(
      deleteFilesSafely({
        [source]: { expectedSha256: sha256(sourceContent) },
      }),
    ).rejects.toMatchObject({
      code: "reference_verification_failed",
      retryable: false,
    });
    expect(await readFile(source, "utf8")).toBe(sourceContent);
  } finally {
    restore();
  }
});

test("file_delete rejects referenced source unless explicitly overridden", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const importer = path.join(folder, "importer.ts");
  await writeFile(source, "export const source = 1;\n");
  await writeFile(
    importer,
    'import { source } from "./source";\nconsole.log(source);\n',
  );

  const content = await readFile(source, "utf8");
  await expect(
    deleteFilesSafely({ [source]: { expectedSha256: sha256(content) } }),
  ).rejects.toThrow("referenced by");
  await deleteFilesSafely({
    [source]: { expectedSha256: sha256(content), forceReferences: true },
  });
  expect(await readFile(source, "utf8").catch(() => undefined)).toBeUndefined();
});

// Exercise the old directory ceiling without creating 100k files on disk.
for (const count of [100_000, 100_001]) {
  test(`file_delete scans ${count} unrelated entries without losing late importers`, async () => {
    const folder = await temporaryRoot();
    const target = path.join(folder, "source.ts");
    const content = "export const source = 1;\n";
    await writeFile(target, content);
    const canonical = await realpath(folder);
    const open = fsPromises.opendir;
    let visited = 0;
    let locked = false;
    const opendir = spyOn(fsPromises, "opendir").mockImplementation((async (
      directory: string,
    ) => {
      if (String(directory) !== canonical) return open(directory);
      return {
        async *[Symbol.asyncIterator]() {
          for (let index = 0; index < count; index++) {
            if (!locked) visited++;
            yield {
              name: `filler-${index}.txt`,
              parentPath: canonical,
              isDirectory: () => false,
              isFile: () => true,
            };
          }
          yield* await open(directory);
        },
      };
    }) as typeof fsPromises.opendir);
    const restore = await mutateBeforeFirstLock(async () => {
      locked = true;
      await writeFile(path.join(folder, "late.ts"), 'import "./source";\n');
    });
    try {
      await expect(
        deleteFilesSafely({ [target]: { expectedSha256: sha256(content) } }),
      ).rejects.toMatchObject({
        code: "reference_verification_failed",
        retryable: false,
        message: expect.stringContaining("late.ts"),
        details: { stage: "recheck" },
      });
      expect(visited).toBe(count);
      expect(await readFile(target, "utf8")).toBe(content);
    } finally {
      restore();
      opendir.mockRestore();
    }
  });
}

test("a late source open failure stops deletion before mutation", async () => {
  const folder = await temporaryRoot();
  const target = path.join(folder, "source.ts");
  const content = "export const source = 1;\n";
  await writeFile(target, content);
  const restore = await mutateBeforeFirstLock(() =>
    writeFile(path.join(folder, "late.ts"), 'import "./source";\n'),
  );
  const open = fs.createReadStream;
  const failure = Object.assign(new Error("open failed"), { code: "EACCES" });
  const create = spyOn(fs, "createReadStream").mockImplementation(
    (file, options) => {
      if (path.basename(String(file)) === "late.ts") throw failure;
      return open(file, options);
    },
  );
  try {
    await expect(
      deleteFilesSafely({ [target]: { expectedSha256: sha256(content) } }),
    ).rejects.toMatchObject({
      code: "reference_verification_failed",
      retryable: true,
      details: { stage: "recheck" },
      cause: failure,
    });
    expect(await readFile(target, "utf8")).toBe(content);
  } finally {
    create.mockRestore();
    restore();
  }
});

test("file_delete fails closed when scanned bytes grow past the per-file limit", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const sourceContent = "export const source = 1;\n";
  await writeFile(source, sourceContent);
  await writeFile(path.join(folder, "importer.ts"), "export const seen = 1;\n");
  const actual = fs.createReadStream;
  const create = spyOn(fs, "createReadStream").mockImplementation(((
    file: unknown,
    options: unknown,
  ) => {
    if (path.basename(String(file)) !== "importer.ts")
      return actual(file as never, options as never);
    // The file on disk is small, but the stream yields over the 2 MiB cap.
    const stream = new PassThrough();
    stream.push(Buffer.alloc(2 * 1024 * 1024 + 1, "x"));
    stream.push(null);
    return stream;
  }) as typeof fs.createReadStream);
  try {
    await expect(
      deleteFilesSafely({
        [source]: { expectedSha256: sha256(sourceContent) },
      }),
    ).rejects.toMatchObject({
      code: "reference_verification_failed",
      retryable: false,
    });
    expect(await readFile(source, "utf8")).toBe(sourceContent);
  } finally {
    create.mockRestore();
  }
});

test("file_delete deletes when a scanned candidate vanishes before the recheck", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const sourceContent = "export const source = 1;\n";
  await writeFile(source, sourceContent);
  const importer = path.join(folder, "importer.ts");
  await writeFile(importer, "export const seen = 1;\n");
  const restore = await mutateBeforeFirstLock(async () => {
    await rm(importer);
  });
  try {
    await deleteFilesSafely({
      [source]: { expectedSha256: sha256(sourceContent) },
    });
    expect(await Bun.file(source).exists()).toBeFalse();
  } finally {
    restore();
  }
});

test("file_delete fails closed when recheck cannot stat a scanned candidate", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const sourceContent = "export const source = 1;\n";
  await writeFile(source, sourceContent);
  await writeFile(path.join(folder, "importer.ts"), "export const seen = 1;\n");
  let armed = false;
  const originalLstat = fsPromises.lstat;
  const lstat = spyOn(fsPromises, "lstat").mockImplementation((async (
    ...args: Parameters<typeof fsPromises.lstat>
  ) => {
    if (armed && String(args[0]).endsWith("importer.ts"))
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return originalLstat(...args);
  }) as typeof fsPromises.lstat);
  const restore = await mutateBeforeFirstLock(async () => {
    armed = true;
  });
  try {
    await expect(
      deleteFilesSafely({
        [source]: { expectedSha256: sha256(sourceContent) },
      }),
    ).rejects.toMatchObject({
      code: "reference_verification_failed",
      retryable: true,
    });
    expect(await readFile(source, "utf8")).toBe(sourceContent);
  } finally {
    restore();
    lstat.mockRestore();
  }
});

test("file_delete fails closed when a changed candidate becomes invalid UTF-8", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const sourceContent = "export const source = 1;\n";
  await writeFile(source, sourceContent);
  const importer = path.join(folder, "importer.ts");
  await writeFile(importer, "export const seen = 1;\n");
  const restore = await mutateBeforeFirstLock(async () => {
    await writeFile(importer, new Uint8Array([0xff, 0xfe, 0xfd, 0x00]));
  });
  try {
    await expect(
      deleteFilesSafely({
        [source]: { expectedSha256: sha256(sourceContent) },
      }),
    ).rejects.toMatchObject({
      code: "reference_verification_failed",
      retryable: false,
    });
    expect(await readFile(source, "utf8")).toBe(sourceContent);
  } finally {
    restore();
  }
});

test("file_delete fails closed when a changed candidate can no longer be read", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const sourceContent = "export const source = 1;\n";
  await writeFile(source, sourceContent);
  const importer = path.join(folder, "importer.ts");
  await writeFile(importer, "export const seen = 1;\n");
  const restore = await mutateBeforeFirstLock(async () => {
    // Replacing the file with a directory makes the recheck read fail with a
    // plain (non-reference) error, which the lane wraps as retryable.
    await rm(importer);
    await mkdir(importer);
  });
  try {
    await expect(
      deleteFilesSafely({
        [source]: { expectedSha256: sha256(sourceContent) },
      }),
    ).rejects.toMatchObject({
      code: "reference_verification_failed",
      retryable: true,
    });
    expect(await readFile(source, "utf8")).toBe(sourceContent);
  } finally {
    restore();
  }
});

test("file_delete fails closed when the fresh recheck walk cannot read a directory", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const sourceContent = "export const source = 1;\n";
  await writeFile(source, sourceContent);
  await writeFile(path.join(folder, "importer.ts"), "export const seen = 1;\n");
  await mkdir(path.join(folder, "nested"));
  await writeFile(
    path.join(folder, "nested", "consumer.ts"),
    "export const seen = 1;\n",
  );
  let armed = false;
  const originalOpendir = fsPromises.opendir;
  const opendir = spyOn(fsPromises, "opendir").mockImplementation((async (
    directory: string,
  ) => {
    if (armed && String(directory).endsWith(`${path.sep}nested`))
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return originalOpendir(directory);
  }) as typeof fsPromises.opendir);
  const restore = await mutateBeforeFirstLock(async () => {
    armed = true;
  });
  try {
    await expect(
      deleteFilesSafely({
        [source]: { expectedSha256: sha256(sourceContent) },
      }),
    ).rejects.toMatchObject({
      code: "reference_verification_failed",
      retryable: true,
    });
    expect(await readFile(source, "utf8")).toBe(sourceContent);
  } finally {
    restore();
    opendir.mockRestore();
  }
});

test("file_delete resolves moved imports from their new directory during recheck", async () => {
  const folder = await temporaryRoot();
  const target = path.join(folder, "source.ts");
  const content = "export const source = 1;\n";
  await writeFile(target, content);
  await mkdir(path.join(folder, "nested"));
  const importer = path.join(folder, "nested", "moved.ts");
  await writeFile(importer, 'import "./source";\n');
  const restore = await mutateBeforeFirstLock(() =>
    fsPromises.rename(importer, path.join(folder, "moved.ts")),
  );
  try {
    await expect(
      deleteFilesSafely({ [target]: { expectedSha256: sha256(content) } }),
    ).rejects.toMatchObject({
      code: "reference_verification_failed",
      retryable: false,
      message: expect.stringContaining("moved.ts"),
      details: { stage: "recheck" },
    });
    expect(await readFile(target, "utf8")).toBe(content);
  } finally {
    restore();
  }
});

test("file_delete only accepts files as targets", async () => {
  const folder = await temporaryRoot();
  const directory = path.join(folder, "subdir");
  await mkdir(directory, { recursive: true });
  await expect(deleteFilesSafely({ [directory]: {} })).rejects.toThrow(
    "file_delete accepts files only",
  );
});

test("file_delete rejects a target that resolves twice in one batch", async () => {
  const folder = await temporaryRoot();
  const filePath = path.join(folder, "note.txt");
  const content = "delete me\n";
  await writeFile(filePath, content);
  await expect(
    deleteFilesSafely({
      [filePath]: { expectedSha256: sha256(content) },
      [`${folder}/./note.txt`]: {
        expectedSha256: sha256(content),
      },
    }),
  ).rejects.toMatchObject({ code: "duplicate_target", retryable: false });
  expect(await readFile(filePath, "utf8")).toBe(content);
});

test("file_delete rejects verifiable files outside configured roots", async () => {
  const folder = await temporaryRoot();
  const outside = path.join(
    await realpath(os.tmpdir()),
    `${path.basename(folder)}-outside.ts`,
  );
  await writeFile(outside, "export const outside = 1;\n");
  try {
    await withConfig(
      {
        cwd: folder,
        env: {
          AST_MCP_ALLOW_ANY_PATH: "1",
          AST_MCP_ALLOW_TEMP_DIRECTORY: "0",
        },
      },
      async () => {
        await expect(deleteFilesSafely({ [outside]: {} })).rejects.toThrow(
          /references cannot be verified/,
        );
      },
    );
    expect(await readFile(outside, "utf8")).toBe("export const outside = 1;\n");
  } finally {
    await rm(outside, { force: true });
  }
});

test("file_delete rolls back committed files when a later removal fails", async () => {
  const folder = await temporaryRoot();
  const a = path.join(folder, "a.txt");
  const b = path.join(folder, "b.txt");
  await writeFile(a, "a\n");
  await writeFile(b, "b\n");
  const originalRm = fsPromises.rm;
  const remove = spyOn(fsPromises, "rm").mockImplementation((async (
    ...args: Parameters<typeof fsPromises.rm>
  ) => {
    if (String(args[0]).endsWith("b.txt")) throw new Error("delete rm failed");
    return originalRm(...args);
  }) as typeof fsPromises.rm);
  try {
    await expect(
      deleteFilesSafely({
        [a]: { expectedSha256: sha256("a\n") },
        [b]: { expectedSha256: sha256("b\n") },
      }),
    ).rejects.toThrow("delete rm failed");
    expect(await readFile(a, "utf8")).toBe("a\n");
    expect(await readFile(b, "utf8")).toBe("b\n");
  } finally {
    remove.mockRestore();
  }
});

test("file_delete aggregates failures when rollback verification fails", async () => {
  const folder = await temporaryRoot();
  const a = path.join(folder, "a.txt");
  const b = path.join(folder, "b.txt");
  await writeFile(a, "a\n");
  await writeFile(b, "b\n");
  let rollbackArmed = false;
  const originalRm = fsPromises.rm;
  const remove = spyOn(fsPromises, "rm").mockImplementation((async (
    ...args: Parameters<typeof fsPromises.rm>
  ) => {
    if (String(args[0]).endsWith("b.txt")) {
      rollbackArmed = true;
      throw new Error("delete rm failed");
    }
    return originalRm(...args);
  }) as typeof fsPromises.rm);
  const originalChmod = fsPromises.chmod;
  const chmod = spyOn(fsPromises, "chmod").mockImplementation((async (
    ...args: Parameters<typeof fsPromises.chmod>
  ) => {
    // Restore with the wrong mode so rollback verification must fail.
    // Toggle owner-write: Windows chmod honours only that bit (readonly),
    // so a fixed 0o777 collapses to the writable snapshot mode there.
    if (rollbackArmed && String(args[0]).endsWith("a.txt"))
      return originalChmod(args[0], Number(args[1]) ^ 0o200);
    return originalChmod(...args);
  }) as typeof fsPromises.chmod);
  let failure: unknown;
  try {
    await deleteFilesSafely({
      [a]: { expectedSha256: sha256("a\n") },
      [b]: { expectedSha256: sha256("b\n") },
    });
  } catch (error) {
    failure = error;
  } finally {
    remove.mockRestore();
    chmod.mockRestore();
  }
  expect(failure).toBeInstanceOf(AggregateError);
  expect(
    (
      failure as AggregateError & {
        details?: { affectedPaths: string[] };
      }
    ).details?.affectedPaths,
  ).toEqual([await realpath(a)]);
  expect(await readFile(b, "utf8")).toBe("b\n");
  await originalChmod(a, 0o666); // undo any Windows readonly bit for cleanup
});

test("file_delete rechecks importers created while the recheck itself parses", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const sourceContent = "export const source = 1;\n";
  const importer = path.join(folder, "importer.ts");
  await writeFile(source, sourceContent);
  await writeFile(importer, "export const seen = 1;\n");
  const originalParse = ParserWorkerPool.prototype.parse;
  let armed = false;
  let created = false;
  const parse = spyOn(ParserWorkerPool.prototype, "parse").mockImplementation(
    async function (
      this: ParserWorkerPool,
      ...args: Parameters<typeof originalParse>
    ) {
      if (armed && !created) {
        created = true;
        // Created during the recheck parse: the first pass's walk already
        // happened, so only a later pass can see this importer.
        await writeFile(
          path.join(folder, "brand-new.ts"),
          'import { source } from "./source";\nconsole.log(source);\n',
        );
      }
      return originalParse.apply(this, args);
    },
  );
  const restore = await mutateBeforeFirstLock(async () => {
    await writeFile(importer, "export const seen = 2;\n");
    armed = true;
  });
  try {
    await expect(
      deleteFilesSafely({
        [source]: { expectedSha256: sha256(sourceContent) },
      }),
    ).rejects.toMatchObject({
      code: "reference_verification_failed",
      retryable: false,
    });
    expect(await readFile(source, "utf8")).toBe(sourceContent);
  } finally {
    restore();
    parse.mockRestore();
  }
});

test("file_delete fails closed when the recheck inventory never stabilizes", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const sourceContent = "export const source = 1;\n";
  const importer = path.join(folder, "importer.ts");
  await writeFile(source, sourceContent);
  await writeFile(importer, "export const seen = 1;\n");
  const originalParse = ParserWorkerPool.prototype.parse;
  let armed = false;
  let churn = 0;
  const parse = spyOn(ParserWorkerPool.prototype, "parse").mockImplementation(
    async function (
      this: ParserWorkerPool,
      ...args: Parameters<typeof originalParse>
    ) {
      if (armed) {
        churn += 1;
        await writeFile(
          path.join(folder, `churn-${churn}.ts`),
          "export const churn = 1;\n",
        );
      }
      return originalParse.apply(this, args);
    },
  );
  const restore = await mutateBeforeFirstLock(async () => {
    await writeFile(importer, "export const seen = 2;\n");
    armed = true;
  });
  let failure: unknown;
  try {
    await deleteFilesSafely({
      [source]: { expectedSha256: sha256(sourceContent) },
    });
  } catch (error) {
    failure = error;
  } finally {
    restore();
    parse.mockRestore();
  }
  expect(failure).toMatchObject({ code: "reference_verification_failed" });
  expect((failure as Error).message).toContain("did not stabilize");
  expect(await readFile(source, "utf8")).toBe(sourceContent);
});

test("file_delete rechecks importers created while the recheck collects candidates", async () => {
  const folder = await temporaryRoot();
  const source = path.join(folder, "source.ts");
  const sourceContent = "export const source = 1;\n";
  await writeFile(source, sourceContent);
  await writeFile(path.join(folder, "importer.ts"), "export const seen = 1;\n");
  const canonical = await realpath(folder);
  let armed = false;
  let created = false;
  const originalOpendir = fsPromises.opendir;
  const opendir = spyOn(fsPromises, "opendir").mockImplementation((async (
    directory: string,
  ) => {
    if (!armed || created || String(directory) !== canonical)
      return originalOpendir(directory);
    created = true;
    const entries: fs.Dirent[] = [];
    for await (const entry of await originalOpendir(directory))
      entries.push(entry);
    return {
      // The file is created after this walk's entries were read, so the
      // collecting pass cannot see it; only the inventory relist can.
      [Symbol.asyncIterator]: async function* () {
        yield* entries;
        await writeFile(
          path.join(folder, "brand-new.ts"),
          'import { source } from "./source";\nconsole.log(source);\n',
        );
      },
    };
  }) as typeof fsPromises.opendir);
  const restore = await mutateBeforeFirstLock(async () => {
    armed = true;
  });
  let failure: unknown;
  try {
    await deleteFilesSafely({
      [source]: { expectedSha256: sha256(sourceContent) },
    });
  } catch (error) {
    failure = error;
  } finally {
    restore();
    opendir.mockRestore();
  }
  expect(failure).toMatchObject({ code: "reference_verification_failed" });
  expect((failure as Error).message).toContain("brand-new.ts");
  expect(await readFile(source, "utf8")).toBe(sourceContent);
});
