import { afterEach, expect, spyOn, test } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { renameFilesSafely } from "../../src/runtime/file-rename";

const roots: string[] = [];
const originalRoots = process.env.AST_MCP_ROOTS;
const originalExternalRoots = process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS;

function hash(value: string) {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

async function temporaryRoot() {
  const root = await fsPromises.realpath(
    await mkdtemp(path.join(os.tmpdir(), "ast-mcp-rename-")),
  );
  roots.push(root);
  await writeFile(path.join(root, "ast-mcp.toml"), "version = 1\n");
  process.env.AST_MCP_ROOTS = root;
  process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS = "1";
  return root;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
  if (originalRoots === undefined) delete process.env.AST_MCP_ROOTS;
  else process.env.AST_MCP_ROOTS = originalRoots;
  if (originalExternalRoots === undefined)
    delete process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS;
  else process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS = originalExternalRoots;
});

test("file_rename atomically batches hash-guarded file moves", async () => {
  const root = await temporaryRoot();
  const first = path.join(root, "first.txt");
  const second = path.join(root, "second.txt");
  const firstDestination = path.join(root, "renamed-first.txt");
  const secondDestination = path.join(root, "renamed-second.txt");
  await writeFile(first, "first\n");
  await writeFile(second, "second\n");

  const result = await renameFilesSafely({
    [first]: { destination: firstDestination, expectedSha256: hash("first\n") },
    [second]: {
      destination: secondDestination,
      expectedSha256: hash("second\n"),
    },
  });

  expect(Object.values(result.files)).toHaveLength(2);
  expect(await readFile(firstDestination, "utf8")).toBe("first\n");
  expect(await readFile(secondDestination, "utf8")).toBe("second\n");
});

test.skipIf(process.platform === "win32")(
  "file_rename fences publication after the destination inherits shared mode",
  async () => {
    const root = await temporaryRoot();
    const source = path.join(root, "source.txt");
    const destination = path.join(root, "nested", "destination.txt");
    await writeFile(source, "source\n");
    await fsPromises.chmod(source, 0o664);

    await renameFilesSafely({
      [source]: { destination, expectedSha256: hash("source\n") },
    });

    await expect(fsPromises.lstat(source)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readFile(destination, "utf8")).toBe("source\n");
    expect((await fsPromises.stat(destination)).mode & 0o777).toBe(0o664);
  },
);

test("file_rename rejects stale context before moving any file", async () => {
  const root = await temporaryRoot();
  const first = path.join(root, "first.txt");
  const second = path.join(root, "second.txt");
  const firstDestination = path.join(root, "renamed-first.txt");
  const secondDestination = path.join(root, "renamed-second.txt");
  await writeFile(first, "first\n");
  await writeFile(second, "second\n");

  await expect(
    renameFilesSafely({
      [first]: {
        destination: firstDestination,
        expectedSha256: hash("first\n"),
      },
      [second]: {
        destination: secondDestination,
        expectedSha256: hash("stale\n"),
      },
    }),
  ).rejects.toThrow("Stale file context");
  expect(await readFile(first, "utf8")).toBe("first\n");
  expect(await readFile(second, "utf8")).toBe("second\n");
});

test("file_rename refuses an existing destination", async () => {
  const root = await temporaryRoot();
  const source = path.join(root, "source.txt");
  const destination = path.join(root, "destination.txt");
  await writeFile(source, "source\n");
  await writeFile(destination, "destination\n");

  await expect(
    renameFilesSafely({
      [source]: { destination, expectedSha256: hash("source\n") },
    }),
  ).rejects.toMatchObject({
    code: "EEXIST",
    message: expect.stringContaining("destination already exists"),
    details: { stage: "rename" },
    suggestedNextCall: expect.stringContaining("file_rename"),
  });
  expect(await readFile(source, "utf8")).toBe("source\n");
});

test("file_rename reports probe failures and probe cleanup failures", async () => {
  const root = await temporaryRoot();
  const source = path.join(root, "source.txt");
  const destination = path.join(root, "destination.txt");
  await writeFile(source, "source\n");

  const actualLink = fsPromises.link.bind(fsPromises);
  const link = spyOn(fsPromises, "link").mockImplementation(
    async (existingPath, newPath) => {
      if (newPath.toString().includes(".ast-mcp-rename-probe-"))
        throw Object.assign(new Error("link unavailable"), { code: "ENOTSUP" });
      await actualLink(existingPath, newPath);
    },
  );
  try {
    await expect(
      renameFilesSafely({
        [source]: { destination, expectedSha256: hash("source\n") },
      }),
    ).rejects.toThrow("requires hard-link support");
  } finally {
    link.mockRestore();
  }

  const actualUnlink = fsPromises.unlink.bind(fsPromises);
  const unlink = spyOn(fsPromises, "unlink").mockImplementation(
    async (filePath) => {
      if (filePath.toString().includes(".ast-mcp-rename-probe-"))
        throw new Error("probe cleanup failed");
      await actualUnlink(filePath);
    },
  );
  try {
    await expect(
      renameFilesSafely({
        [source]: { destination, expectedSha256: hash("source\n") },
      }),
    ).rejects.toThrow("residual probe");
  } finally {
    unlink.mockRestore();
  }
});

test("file_rename cleans the current destination after source unlink failure", async () => {
  const root = await temporaryRoot();
  const source = path.join(root, "source.txt");
  const destination = path.join(root, "destination.txt");
  await writeFile(source, "source\n");
  const actualUnlink = fsPromises.unlink.bind(fsPromises);
  const canonicalSource = await fsPromises.realpath(source);
  const unlink = spyOn(fsPromises, "unlink").mockImplementation(
    async (file) => {
      if (String(file) === canonicalSource)
        throw new Error("source unlink failed");
      return actualUnlink(file);
    },
  );
  try {
    await expect(
      renameFilesSafely({
        [source]: { destination, expectedSha256: hash("source\n") },
      }),
    ).rejects.toThrow("source unlink failed");
    expect(await readFile(source, "utf8")).toBe("source\n");
    await expect(readFile(destination, "utf8")).rejects.toThrow();
  } finally {
    unlink.mockRestore();
  }
});

test("file_rename reports current cleanup and rollback failures", async () => {
  const cleanupRoot = await temporaryRoot();
  const cleanupSource = path.join(cleanupRoot, "source.txt");
  const cleanupDestination = path.join(cleanupRoot, "destination.txt");
  await writeFile(cleanupSource, "source\n");
  const actualUnlink = fsPromises.unlink.bind(fsPromises);
  const canonicalCleanupSource = await fsPromises.realpath(cleanupSource);
  const canonicalCleanupDestination = path.join(
    path.dirname(canonicalCleanupSource),
    path.basename(cleanupDestination),
  );
  const cleanupUnlink = spyOn(fsPromises, "unlink").mockImplementation(
    async (file) => {
      if (String(file) === canonicalCleanupSource)
        throw new Error("source unlink failed");
      if (String(file) === canonicalCleanupDestination)
        throw new Error("destination cleanup failed");
      return actualUnlink(file);
    },
  );
  try {
    await expect(
      renameFilesSafely({
        [cleanupSource]: {
          destination: cleanupDestination,
          expectedSha256: hash("source\n"),
        },
      }),
    ).rejects.toThrow("cleaning up the current destination");
  } finally {
    cleanupUnlink.mockRestore();
  }

  const rollbackRoot = await temporaryRoot();
  const first = path.join(rollbackRoot, "first.txt");
  const second = path.join(rollbackRoot, "second.txt");
  const firstDestination = path.join(rollbackRoot, "first-new.txt");
  const secondDestination = path.join(rollbackRoot, "second-new.txt");
  await writeFile(first, "first\n");
  await writeFile(second, "second\n");
  const canonicalSecond = await fsPromises.realpath(second);
  const canonicalFirstDestination = path.join(
    path.dirname(canonicalSecond),
    path.basename(firstDestination),
  );
  const rollbackUnlink = spyOn(fsPromises, "unlink").mockImplementation(
    async (file) => {
      if (String(file) === canonicalSecond)
        throw new Error("second unlink failed");
      if (String(file) === canonicalFirstDestination)
        throw new Error("rollback unlink failed");
      return actualUnlink(file);
    },
  );
  try {
    await expect(
      renameFilesSafely({
        [first]: {
          destination: firstDestination,
          expectedSha256: hash("first\n"),
        },
        [second]: {
          destination: secondDestination,
          expectedSha256: hash("second\n"),
        },
      }),
    ).rejects.toThrow("rollback was incomplete");
  } finally {
    rollbackUnlink.mockRestore();
  }
});

test("file_rename rejects directories and duplicate resolved sources", async () => {
  const root = await temporaryRoot();
  const directory = path.join(root, "directory");
  await fsPromises.mkdir(directory);
  await expect(
    renameFilesSafely({
      [directory]: {
        destination: path.join(root, "directory-new"),
        expectedSha256: "0".repeat(64),
      },
    }),
  ).rejects.toThrow("accepts files only");

  const source = path.join(root, "source.txt");
  await writeFile(source, "source\n");
  await fsPromises.mkdir(path.join(root, "nested"));
  const canonicalSource = await fsPromises.realpath(source);
  await expect(
    renameFilesSafely({
      [canonicalSource]: {
        destination: path.join(root, "first-destination.txt"),
        expectedSha256: hash("source\n"),
      },
      [`${path.dirname(canonicalSource)}/nested/../source.txt`]: {
        destination: path.join(root, "second-destination.txt"),
        expectedSha256: hash("source\n"),
      },
    }),
  ).rejects.toThrow("source appears more than once");
});

test("file_rename creates nested shared destination parents without markers", async () => {
  const root = await temporaryRoot();
  const first = path.join(root, "first.txt");
  const second = path.join(root, "second.txt");
  await writeFile(first, "first");
  await writeFile(second, "second");
  const firstDestination = path.join(root, "new/deep/first.txt");
  const secondDestination = path.join(root, "new/deep/second.txt");
  await renameFilesSafely({
    [first]: { destination: firstDestination, expectedSha256: hash("first") },
    [second]: {
      destination: secondDestination,
      expectedSha256: hash("second"),
    },
  });
  expect(await readFile(firstDestination, "utf8")).toBe("first");
  expect(await readFile(secondDestination, "utf8")).toBe("second");
  expect(
    (await fsPromises.readdir(path.dirname(firstDestination))).sort(),
  ).toEqual(["first.txt", "second.txt"]);
});

test("file_rename removes created parents on probe failure and preserves errno causes", async () => {
  const root = await temporaryRoot();
  const source = path.join(root, "source.txt");
  await writeFile(source, "source");
  for (const code of [
    "ENOENT",
    "EACCES",
    "EXDEV",
    "ENOTSUP",
    "EOPNOTSUPP",
    "ENOSYS",
    "EIO",
    "ENOSPC",
    "EMFILE",
    "EROFS",
  ]) {
    const destination = path.join(root, code, "deep/destination.txt");
    const cause = Object.assign(new Error("injected probe failure"), { code });
    const actual = fsPromises.link.bind(fsPromises);
    const link = spyOn(fsPromises, "link").mockImplementation(
      async (from, to) => {
        if (to.toString().includes(".ast-mcp-rename-probe-")) throw cause;
        return actual(from, to);
      },
    );
    try {
      let failure: unknown;
      try {
        await renameFilesSafely({
          [source]: { destination, expectedSha256: hash("source") },
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({
        code,
        cause,
        details: { stage: "rename", reason: "link_probe", osCode: code },
        suggestedNextCall: expect.any(String),
      });
      const message = (failure as Error).message;
      if (["EIO", "ENOSPC", "EMFILE", "EROFS"].includes(code)) {
        expect(message).toBe("file_rename filesystem link operation failed");
        expect(message).not.toContain("requires hard-link support");
      } else if (["EXDEV", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(code)) {
        expect(message).toContain("requires hard-link support");
      }
      await expect(fsPromises.lstat(path.join(root, code))).rejects.toThrow();
      expect(await readFile(source, "utf8")).toBe("source");
    } finally {
      link.mockRestore();
    }
  }
});

test("file_rename destination races preserve concurrent files", async () => {
  const root = await temporaryRoot();
  const source = path.join(root, "source.txt");
  const destination = path.join(root, "new/deep/destination.txt");
  await writeFile(source, "source");
  const actual = fsPromises.link.bind(fsPromises);
  const link = spyOn(fsPromises, "link").mockImplementation(
    async (from, to) => {
      if (to.toString() === destination)
        await writeFile(destination, "concurrent");
      return actual(from, to);
    },
  );
  try {
    await expect(
      renameFilesSafely({
        [source]: { destination, expectedSha256: hash("source") },
      }),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(source, "utf8")).toBe("source");
    expect(await readFile(destination, "utf8")).toBe("concurrent");
  } finally {
    link.mockRestore();
  }
});

test("file_rename cancellation after parent creation removes owned empty parents", async () => {
  const root = await temporaryRoot();
  const source = path.join(root, "source.txt");
  const destination = path.join(root, "new/deep/destination.txt");
  await writeFile(source, "source");
  const controller = new AbortController();
  const actual = fsPromises.link.bind(fsPromises);
  const link = spyOn(fsPromises, "link").mockImplementation(
    async (from, to) => {
      await actual(from, to);
      if (to.toString().includes(".ast-mcp-rename-probe-")) controller.abort();
    },
  );
  try {
    await expect(
      renameFilesSafely(
        { [source]: { destination, expectedSha256: hash("source") } },
        controller.signal,
      ),
    ).rejects.toThrow();
    await expect(fsPromises.lstat(path.join(root, "new"))).rejects.toThrow();
    expect(await readFile(source, "utf8")).toBe("source");
  } finally {
    link.mockRestore();
  }
});

test("file_rename rollback restores sources and removes shared created parents", async () => {
  const root = await temporaryRoot();
  const first = path.join(root, "first.txt");
  const second = path.join(root, "second.txt");
  const firstDestination = path.join(root, "new/deep/first.txt");
  const secondDestination = path.join(root, "new/deep/second.txt");
  await writeFile(first, "first");
  await writeFile(second, "second");
  const actual = fsPromises.unlink.bind(fsPromises);
  const unlink = spyOn(fsPromises, "unlink").mockImplementation(
    async (file) => {
      if (file.toString() === second)
        throw new Error("second source unlink failed");
      return actual(file);
    },
  );
  try {
    await expect(
      renameFilesSafely({
        [first]: {
          destination: firstDestination,
          expectedSha256: hash("first"),
        },
        [second]: {
          destination: secondDestination,
          expectedSha256: hash("second"),
        },
      }),
    ).rejects.toThrow("second source unlink failed");
    expect(await readFile(first, "utf8")).toBe("first");
    expect(await readFile(second, "utf8")).toBe("second");
    await expect(fsPromises.lstat(path.join(root, "new"))).rejects.toThrow();
  } finally {
    unlink.mockRestore();
  }
});
