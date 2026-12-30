import { afterEach, expect, spyOn, test } from "bun:test";
import * as nativeFs from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { withConfig } from "../../src/config";
import {
  parseSource,
  ParserWorkerPool,
} from "../../src/intelligence/parser/index.ts";
import { managedStorageFilter } from "../../src/intelligence/workspace/storage";
import { privateDebugPath } from "../../src/runtime/debug-path";
import { deleteFilesSafely } from "../../src/runtime/file-delete";
import { sha256 } from "../../src/runtime/hash";
import {
  createReferenceIndex,
  walkReferenceInventory,
} from "../../src/runtime/reference-inventory";
import { createMockTime } from "../support/mock-time";

let root: string;
const content = "export const value = 1;\n";
async function fixture() {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "ast-inventory-")),
  );
  await fs.writeFile(path.join(root, "ast-mcp.toml"), "version = 1\n");
  const target = path.join(root, "target.ts");
  await fs.writeFile(target, content);
  return {
    target,
    remove: (signal?: AbortSignal) =>
      withConfig(
        {
          cwd: root,
          env: { AST_MCP_ROOTS: root, AST_MCP_ALLOW_EXTERNAL_ROOTS: "1" },
        },
        () =>
          deleteFilesSafely(
            { [target]: { expectedSha256: sha256(content) } },
            signal,
          ),
      ),
  };
}

afterEach(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
});

test("the private index retains and removes eligible paths beyond its page cache", () => {
  using index = createReferenceIndex();
  const prefix = "project/".repeat(8);
  for (let i = 0; i <= 100_000; i++)
    index.put(prefix + i, String(i), "digest", [], 0);
  for (const i of [0, 50_000, 100_000]) {
    expect(index.get(prefix + i)?.fingerprint).toBe(String(i));
    index.mark(prefix + i, 1);
  }
  index.discardMissing(1);
  expect(index.get(prefix + 1)).toBeNull();
  expect(index.get(prefix + 100_000)?.epoch).toBe(1);
  using isolated = createReferenceIndex();
  expect(isolated.get(prefix + 100_000)).toBeNull();
});

test("the walker excludes nested checkouts, private aliases and symlinks but includes untracked sources", async () => {
  await fixture();
  const linked = path.join(root, "linked");
  const git = path.join(root, ".git");
  const worktree = path.join(git, "worktrees", "linked");
  await fs.mkdir(worktree, { recursive: true });
  await fs.mkdir(linked);
  await fs.writeFile(path.join(linked, ".git"), `gitdir: ${worktree}\n`);
  await fs.writeFile(path.join(worktree, "commondir"), "../..\n");
  await fs.writeFile(path.join(worktree, "gitdir"), path.join(linked, ".git"));
  const logs = path.join(root, "ast-mcp", "logs");
  for (const directory of [
    logs,
    linked,
    path.join(root, "node_modules"),
    path.join(root, ".hidden"),
  ]) {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "private.ts"), content);
  }
  const log = path.join(logs, "private.ndjson");
  await fs.writeFile(log, content);
  await fs.link(log, path.join(root, "alias.ts"));
  if (process.platform !== "win32")
    await fs.symlink(log, path.join(root, "link.ts"));
  const key = process.platform === "win32" ? "LOCALAPPDATA" : "XDG_STATE_HOME";
  const previous = process.env[key];
  process.env[key] = root;
  try {
    const names: string[] = [];
    for await (const candidate of walkReferenceInventory(
      root,
      new AbortController().signal,
    ))
      names.push(path.relative(root, candidate));
    expect(names.sort()).toEqual(["ast-mcp.toml", "target.ts"]);
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

for (const failure of ["exhausted", "unreadable"]) {
  test(`an ${failure} debug alias check cannot hide an untracked importer`, async () => {
    const { remove, target } = await fixture();
    const logs = path.join(root, "ast-mcp", "logs");
    const importer = path.join(root, "untracked.ts");
    await fs.mkdir(logs, { recursive: true });
    await fs.writeFile(importer, 'import "./target";\n');
    await fs.link(importer, path.join(root, ".hidden"));
    if (failure === "exhausted") {
      for (let i = 0; i < 1024; i++)
        await fs.writeFile(path.join(logs, String(i)), "");
    }
    const key =
      process.platform === "win32" ? "LOCALAPPDATA" : "XDG_STATE_HOME";
    const previous = process.env[key];
    process.env[key] = root;
    const open = nativeFs.opendirSync;
    const access = spyOn(nativeFs, "opendirSync").mockImplementation(
      (directory, options) => {
        if (failure === "unreadable" && directory === logs)
          throw Object.assign(new Error("debug directory unavailable"), {
            code: "EACCES",
          });
        return open(directory, options);
      },
    );
    try {
      expect(privateDebugPath(importer)).toBeTrue();
      expect(managedStorageFilter(root)(importer)).toBeTrue();
      await expect(remove()).rejects.toMatchObject({
        code: "reference_verification_failed",
        details: { stage: "inventory" },
      });
      expect(await fs.readFile(target, "utf8")).toBe(content);
    } finally {
      access.mockRestore();
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });
}

test("source parsing starts before inventory reads beyond its two lanes", async () => {
  const { remove, target } = await fixture();
  for (const name of ["a.ts", "b.ts", "c.ts"])
    await fs.writeFile(path.join(root, name), content);
  const parse = spyOn(ParserWorkerPool.prototype, "parse").mockRejectedValue(
    new Error("parse failure"),
  );
  let pulled = 0;
  let closed = false;
  const open = fs.opendir;
  const inventory = spyOn(fs, "opendir").mockImplementation((async (
    dir: string,
  ) => {
    if (dir !== root) return open(dir);
    return {
      async *[Symbol.asyncIterator]() {
        try {
          for (const name of ["a.ts", "b.ts", "c.ts"]) {
            pulled++;
            yield {
              name,
              parentPath: root,
              isFile: () => true,
              isDirectory: () => false,
            };
          }
        } finally {
          closed = true;
        }
      },
    };
  }) as typeof fs.opendir);
  try {
    await expect(remove()).rejects.toMatchObject({
      code: "reference_verification_failed",
      details: { stage: "parse", candidates: 2 },
    });
    expect(pulled).toBe(2);
    expect(closed).toBeTrue();
    expect(await fs.readFile(target, "utf8")).toBe(content);
  } finally {
    inventory.mockRestore();
    parse.mockRestore();
  }
});

test("partial parser facts cannot prove that the target is unreferenced", async () => {
  const { remove, target } = await fixture();
  await fs.writeFile(path.join(root, "importer.ts"), 'import "./target";\n');
  const parse = spyOn(ParserWorkerPool.prototype, "parse").mockImplementation(
    async (request) => parseSource({ ...request, maxNodes: 1 }),
  );
  try {
    await expect(remove()).rejects.toMatchObject({
      code: "reference_verification_failed",
      retryable: false,
      details: { stage: "parse" },
    });
    expect(await fs.readFile(target, "utf8")).toBe(content);
  } finally {
    parse.mockRestore();
  }
});

test("the 256 MiB aggregate limit counts every source across both parser lanes", async () => {
  const { remove, target } = await fixture();
  const source = path.join(root, "0.ts");
  await fs.writeFile(source, Buffer.alloc(2 * 1024 * 1024, 32));
  for (let i = 1; i < 129; i++)
    await fs.link(source, path.join(root, `${i}.ts`));
  // Reuse one valid parse without retaining hundreds of MiB of mock arguments.
  const facts = parseSource({ languageId: "typescript", source: "" });
  const parse = spyOn(ParserWorkerPool.prototype, "parse").mockImplementation(
    async () => {
      parse.mockClear();
      return facts;
    },
  );
  try {
    const failure = await remove().catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: "reference_verification_failed",
      retryable: false,
      details: { stage: "input", sourceByteLimit: 256 * 1024 * 1024 },
    });
    expect(
      (failure as { details: { sourceBytes: number } }).details.sourceBytes,
    ).toBeGreaterThan(256 * 1024 * 1024);
    expect(await fs.readFile(target, "utf8")).toBe(content);
  } finally {
    parse.mockRestore();
  }
});

test("a truncated last UTF-8 sequence fails during decoder flush", async () => {
  const { remove, target } = await fixture();
  await fs.writeFile(
    path.join(root, "broken.ts"),
    new Uint8Array([47, 47, 0xc3]),
  );
  await expect(remove()).rejects.toMatchObject({
    code: "reference_verification_failed",
    retryable: false,
    details: { stage: "input", sourceBytes: 3 },
  });
  expect(await fs.readFile(target, "utf8")).toBe(content);
});

for (const phase of [
  "inventory",
  "recheck",
  "deadline",
  "cancel",
  "cancel-recheck",
]) {
  test(`incomplete ${phase} cannot authorize deletion`, async () => {
    const { remove, target } = await fixture();
    const clock = createMockTime();
    const controller = new AbortController();
    const open = fs.opendir;
    let opened = 0;
    const inventory = spyOn(fs, "opendir").mockImplementation(
      async (dir, options) => {
        if (dir === root && ++opened === (phase.endsWith("recheck") ? 3 : 1)) {
          if (phase.startsWith("cancel"))
            controller.abort(new Error("caller cancelled"));
          else if (phase === "deadline") await clock.advanceBy(120_000);
          else throw new Error("unavailable directory");
        }
        return open(dir, options);
      },
    );
    try {
      if (phase.startsWith("cancel"))
        await expect(remove(controller.signal)).rejects.toThrow(
          "caller cancelled",
        );
      else
        await expect(remove()).rejects.toMatchObject({
          code: "reference_verification_failed",
          retryable: true,
          details: { stage: phase },
        });
      expect(await fs.readFile(target, "utf8")).toBe(content);
    } finally {
      inventory.mockRestore();
      clock.dispose();
    }
  });
}
