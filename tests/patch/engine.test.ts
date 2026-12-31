import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { patchFile, writeFileSafely } from "../../src/patch/engine";
import { sha256 } from "../../src/runtime/hash";
import { withFileLock, withFileLocks } from "../../src/runtime/locks";
import {
  createMockTime,
  deferred,
  flushMicrotasks,
} from "../support/mock-time";

beforeEach(() => {
  createMockTime();
});

const folders: string[] = [];
afterEach(async () => {
  delete process.env.AST_MCP_ROOTS;
  delete process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS;
  await Promise.all(
    folders
      .splice(0)
      .map((folder) => rm(folder, { force: true, recursive: true })),
  );
});
async function root() {
  const folder = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-engine-"));
  folders.push(folder);
  await writeFile(path.join(folder, "ast-mcp.toml"), "version = 1\n");
  process.env.AST_MCP_ROOTS = folder;
  process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS = "1";
  return folder;
}

describe("write state machine", () => {
  test("creates and SHA-guards files", async () => {
    const folder = await root();
    const file = path.join(folder, "note.txt");
    const created = await writeFileSafely({
      content: "# title\n",
      filePath: file,
    });
    expect(created.created).toBeTrue();
    await expect(
      writeFileSafely({ content: "# changed\n", filePath: file }),
    ).rejects.toThrow("requires expectedSha256");
    await writeFileSafely({
      content: "# changed\n",
      expectedSha256: sha256(await readFile(file, "utf8")),
      filePath: file,
    });
    expect(await readFile(file, "utf8")).toContain("changed");
  });
  test("structural overwrites and invalid JSON fail before publication", async () => {
    const folder = await root();
    const filePath = path.join(folder, "value.ts");
    const original = "export const value = 1;\n";
    await writeFile(filePath, original);
    await expect(
      writeFileSafely({
        filePath,
        content: "",
        expectedSha256: sha256(original),
      }),
    ).rejects.toMatchObject({
      details: { stage: "write", reason: "structural_overwrite" },
      suggestedNextCall: "file_patch",
    });
    expect(await readFile(filePath, "utf8")).toBe(original);
    const json = path.join(folder, "value.json");
    await writeFile(json, "{}");
    await expect(
      patchFile({
        filePath: json,
        expectedSha256: sha256("{}"),
        aiderBlock: { search: "{}", replace: "{" },
        patchStrategy: "aider_block",
      }),
    ).rejects.toMatchObject({ code: "candidate_parse_error" });
    expect(await readFile(json, "utf8")).toBe("{}");
  });
  test("routes unsupported files to aider blocks", async () => {
    const folder = await root();
    const file = path.join(folder, "data.txt");
    await writeFile(file, "alpha\nbeta\n");
    const hash = sha256(await readFile(file, "utf8"));
    await expect(
      patchFile({
        astRule: { fix: "gamma", pattern: "beta" },
        expectedSha256: hash,
        filePath: file,
        patchStrategy: "ast",
      }),
    ).rejects.toThrow("aider_block");
    const result = await patchFile({
      aiderBlock: { replace: "gamma", search: "beta" },
      expectedSha256: hash,
      filePath: file,
      patchStrategy: "aider_block",
    });
    expect(result.strategy).toBe("aider_block");
  });
  test("rejects paths outside roots and stale hashes", async () => {
    const folder = await root();
    const file = path.join(folder, "value.ts");
    await writeFile(file, "const value = 1\n");
    await expect(
      patchFile({
        astRule: { fix: "replacement", pattern: "value" },
        expectedSha256: "0".repeat(64),
        filePath: file,
        patchStrategy: "ast",
      }),
    ).rejects.toThrow("Stale");
    await expect(
      writeFileSafely({
        content: "x",
        filePath: path.join(path.parse(folder).root, "ast-mcp-outside.md"),
      }),
    ).rejects.toThrow("outside");
  });

  test("serializes contending file locks and normalizes multi-file requests", async () => {
    const folder = await root();
    const file = path.join(folder, "value.txt");
    const entered = deferred<void>();
    const release = deferred<void>();
    const first = withFileLock(file, async () => {
      entered.resolve();
      await release.promise;
      return "first";
    });
    await entered.promise;
    let secondEntered = false;
    const contending = withFileLock(file, async () => {
      secondEntered = true;
      return "locked";
    });
    await flushMicrotasks();
    expect(secondEntered).toBeFalse();
    release.resolve();
    expect(await first).toBe("first");
    expect(await contending).toBe("locked");
    const second = path.join(folder, "second.txt");
    expect(
      await withFileLocks([second, file, second], async () => "multi-locked"),
    ).toBe("multi-locked");
    expect(
      await withFileLock(
        path.join(folder, "missing", "value.txt"),
        async () => "no",
      ),
    ).toBe("no");
  });
});
