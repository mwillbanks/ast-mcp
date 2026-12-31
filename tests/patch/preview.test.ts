import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DiffMatchPatch } from "diff-match-patch-ts";

import { withConfig } from "../../src/config";
import { lineHunks, patchFiles } from "../../src/patch/engine";
import { hermeticConfig } from "../support/hermetic-config";
import { createMockTime } from "../support/mock-time";

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

test("file_patch preview uses the normal AST and Aider contract without committing", async () => {
  const folder = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "ast-mcp-preview-")),
  );
  await writeFile(path.join(folder, "ast-mcp.toml"), "version = 1\n");
  process.env.AST_MCP_ROOTS = folder;
  process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS = "1";
  try {
    const source = path.join(folder, "value.ts");
    const sourceContent = "const value = 1;\n";
    await writeFile(source, sourceContent);
    const astResult = await patchFiles({
      [source]: {
        astRules: [{ fix: "const $A = 2", pattern: "const $A = $B" }],
        diff: true,
        expectedSha256: sha256(sourceContent),
        patchStrategy: "ast",
        preview: true,
      },
    });
    const astPreview = (
      astResult.files as Record<string, Record<string, unknown>>
    )[source];
    expect(astPreview.preview).toBeTrue();
    expect(astPreview.changed).toBeTrue();
    expect(astPreview.diff).toContain("+const value = 2");
    expect(await readFile(source, "utf8")).toBe(sourceContent);

    const notes = path.join(folder, "notes.md");
    const notesContent = "alpha\nbeta\n";
    await writeFile(notes, notesContent);
    const aiderResult = await patchFiles({
      [notes]: {
        aiderBlocks: [
          { replace: "one", search: "alpha" },
          { replace: "two", search: "beta" },
        ],
        diff: true,
        expectedSha256: sha256(notesContent),
        patchStrategy: "aider_block",
        preview: true,
      },
    });
    const aiderPreview = (
      aiderResult.files as Record<string, Record<string, unknown>>
    )[notes];
    expect(aiderPreview.preview).toBeTrue();
    expect(aiderPreview.diff).toContain("+one");
    expect(await readFile(notes, "utf8")).toBe(notesContent);
  } finally {
    delete process.env.AST_MCP_ROOTS;
    delete process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS;
    await rm(folder, { force: true, recursive: true });
  }
});

function formatStages(folder: string) {
  return readdir(folder).then((names) =>
    names.filter((name) => name.startsWith(".ast-mcp-format-")),
  );
}

test("file_patch preview commits the previewed candidate unchanged", async () => {
  const folder = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "ast-mcp-preview-format-")),
  );
  process.env.AST_MCP_ROOTS = folder;
  process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS = "1";
  await mkdir(path.join(folder, ".git"));
  await writeFile(
    path.join(folder, "ast-mcp.toml"),
    [
      "version = 2",
      "[[paths]]",
      'id = "workspace"',
      'path = "."',
      'policies = { read = "allow", write = "allow" }',
      "",
    ].join("\n"),
  );
  const options = {
    cwd: folder,
    env: {
      APPDATA: path.join(folder, "xdg"),
      XDG_CONFIG_HOME: path.join(folder, "xdg"),
    },
  };
  try {
    await withConfig(options, async () => {
      const notes = path.join(folder, "notes.txt");
      const notesContent = "hello world\n";
      await writeFile(notes, notesContent);
      const preview = await patchFiles({
        [notes]: {
          aiderBlocks: [{ replace: "hi world", search: "hello world" }],
          diff: true,
          expectedSha256: sha256(notesContent),
          patchStrategy: "aider_block",
          preview: true,
        },
      });
      const result = (preview.files as Record<string, Record<string, unknown>>)[
        notes
      ];
      expect(result.preview).toBeTrue();
      expect(String(result.diff)).toContain("+hi world");
      expect(String(result.diff)).not.toContain("HI WORLD");
      expect(result.sha256).toBe(sha256("hi world\n"));
      expect(await readFile(notes, "utf8")).toBe(notesContent);
      expect(await formatStages(folder)).toEqual([]);
      await expect(
        patchFiles({
          [notes]: {
            preview: true,
            expectedSha256: sha256(notesContent),
            previewReceipt: String(result.previewReceipt),
          },
        }),
      ).rejects.toMatchObject({ code: "patch_strategy_arguments" });
      expect(await readFile(notes, "utf8")).toBe(notesContent);
      await expect(
        patchFiles({
          [notes]: {
            expectedSha256: "0".repeat(64),
            previewReceipt: result.previewReceipt as string,
          },
        }),
      ).rejects.toThrow("Stale file context");

      const committed = await patchFiles({
        [notes]: {
          expectedSha256: sha256(notesContent),
          previewReceipt: result.previewReceipt as string,
        },
      });
      const committedResult = (
        committed.files as Record<string, Record<string, unknown>>
      )[notes];
      expect(await readFile(notes, "utf8")).toBe("hi world\n");
      expect(committedResult.sha256).toBe(sha256("hi world\n"));
      expect(committedResult.sha256).toBe(result.sha256);
      expect(committedResult.receiptCommitted).toBeTrue();

      const markdown = path.join(folder, "notes.md");
      const markdownContent = "alpha\n";
      await writeFile(markdown, markdownContent);
      const mdPreview = await patchFiles({
        [markdown]: {
          aiderBlocks: [{ replace: "beta", search: "alpha" }],
          diff: true,
          expectedSha256: sha256(markdownContent),
          patchStrategy: "aider_block",
          preview: true,
        },
      });
      const mdResult = (
        mdPreview.files as Record<string, Record<string, unknown>>
      )[markdown];
      expect(String(mdResult.diff)).toContain("+beta");
      expect(String(mdResult.diff)).not.toContain("!");
      expect(await readFile(markdown, "utf8")).toBe(markdownContent);
      expect(await formatStages(folder)).toEqual([]);

      await patchFiles({
        [markdown]: {
          aiderBlocks: [{ replace: "beta", search: "alpha" }],
          expectedSha256: sha256(markdownContent),
          patchStrategy: "aider_block",
        },
      });
      expect(await readFile(markdown, "utf8")).toBe("beta\n");
      expect(await formatStages(folder)).toEqual([]);

      const source = path.join(folder, "value.ts");
      const sourceContent = "const value = 1;\nconst other=2;\n";
      await writeFile(source, sourceContent);
      const astPreview = await patchFiles({
        [source]: {
          astRules: [{ fix: "const value = 2", pattern: "const value = $B" }],
          diff: true,
          expectedSha256: sha256(sourceContent),
          patchStrategy: "ast",
          preview: true,
        },
      });
      const astResult = (
        astPreview.files as Record<string, Record<string, unknown>>
      )[source];
      expect(String(astResult.diff)).toContain("+const value = 2");
      expect(String(astResult.diff)).not.toContain("formatted");
      expect(await readFile(source, "utf8")).toBe(sourceContent);
      expect(await formatStages(folder)).toEqual([]);

      await patchFiles({
        [source]: {
          astRules: [{ fix: "const value = 2", pattern: "const value = $B" }],
          expectedSha256: sha256(sourceContent),
          patchStrategy: "ast",
        },
      });
      expect(await readFile(source, "utf8")).toBe(
        "const value = 2\nconst other=2;\n",
      );
      expect(await formatStages(folder)).toEqual([]);
    });
  } finally {
    delete process.env.AST_MCP_ROOTS;
    delete process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS;
    await rm(folder, { force: true, recursive: true });
  }
});

test("file_patch returns changed line counts and a diff only on request", async () => {
  const folder = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "ast-mcp-diff-opt-in-")),
  );
  await writeFile(path.join(folder, "ast-mcp.toml"), "version = 1\n");
  process.env.AST_MCP_ROOTS = folder;
  process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS = "1";
  try {
    const notes = path.join(folder, "notes.md");
    const original = "alpha\nbeta\ngamma\n";
    await writeFile(notes, original);
    const request = {
      aiderBlocks: [{ replace: "BETA\nextra", search: "beta" }],
      expectedSha256: sha256(original),
      patchStrategy: "aider_block" as const,
    };
    const fileResult = (result: Record<string, unknown>) =>
      (result.files as Record<string, Record<string, unknown>>)[notes]!;

    const preview = fileResult(
      await patchFiles({ [notes]: { ...request, preview: true } }),
    );
    expect(preview.diff).toBeUndefined();
    expect(preview.changedLines).toEqual({
      added: 2,
      removed: 1,
      startLine: 2,
    });

    const plainCommit = fileResult(await patchFiles({ [notes]: request }));
    expect(plainCommit.diff).toBeUndefined();
    expect(plainCommit.changedLines).toEqual(preview.changedLines);
    await writeFile(notes, original);

    const committed = fileResult(
      await patchFiles({ [notes]: { ...request, diff: true } }),
    );
    expect(committed.preview).toBeFalse();
    expect(committed.changedLines).toEqual({
      added: 2,
      removed: 1,
      startLine: 2,
    });
    expect(String(committed.diff)).toContain("-beta\n+BETA\n+extra");
    expect(await readFile(notes, "utf8")).toBe("alpha\nBETA\nextra\ngamma\n");

    const separated = "alpha\nkeep\nomega\n";
    await writeFile(notes, separated);
    const separatedPreview = fileResult(
      await patchFiles({
        [notes]: {
          aiderBlocks: [
            { replace: "ALPHA", search: "alpha" },
            { replace: "OMEGA", search: "omega" },
          ],
          diff: true,
          expectedSha256: sha256(separated),
          patchStrategy: "aider_block",
          preview: true,
        },
      }),
    );
    expect(separatedPreview.changedLines).toEqual({
      added: 2,
      removed: 2,
      startLine: 1,
    });
    expect(String(separatedPreview.diff)).not.toContain("keep");

    const receiptCommit = fileResult(
      await patchFiles({
        [notes]: {
          diff: true,
          expectedSha256: sha256(separated),
          previewReceipt: separatedPreview.previewReceipt as string,
        },
      }),
    );
    expect(receiptCommit.receiptCommitted).toBeTrue();
    expect(receiptCommit.changedLines).toEqual(separatedPreview.changedLines);
    expect(receiptCommit.diff).toBe(separatedPreview.diff);
  } finally {
    delete process.env.AST_MCP_ROOTS;
    delete process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS;
    await rm(folder, { force: true, recursive: true });
  }
});

test("file_patch counts end-of-file and line-ending changes as real lines", async () => {
  const folder = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "ast-mcp-diff-eof-")),
  );
  await writeFile(path.join(folder, "ast-mcp.toml"), "version = 1\n");
  process.env.AST_MCP_ROOTS = folder;
  process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS = "1";
  try {
    const notes = path.join(folder, "notes.md");
    const preview = async (
      content: string,
      search: string,
      replace: string,
    ) => {
      await writeFile(notes, content);
      const result = await patchFiles({
        [notes]: {
          aiderBlocks: [{ replace, search }],
          diff: true,
          expectedSha256: sha256(content),
          patchStrategy: "aider_block",
          preview: true,
        },
      });
      return (result.files as Record<string, Record<string, unknown>>)[notes]!;
    };

    const emptied = await preview("alpha", "alpha", "");
    expect(emptied.changedLines).toEqual({
      added: 0,
      removed: 1,
      startLine: 1,
    });
    expect(String(emptied.diff)).toEndWith(
      "\n@@ -1,1 +0,0 @@\n-alpha\n\\ No newline at end of file",
    );

    const terminated = await preview("alpha", "alpha", "alpha\n");
    expect(terminated.changedLines).toEqual({
      added: 1,
      removed: 1,
      startLine: 1,
    });
    expect(String(terminated.diff)).toContain(
      "-alpha\n\\ No newline at end of file\n+alpha",
    );

    const unterminated = await preview("alpha\n", "alpha\n", "alpha");
    expect(unterminated.changedLines).toEqual(terminated.changedLines);
    expect(String(unterminated.diff)).toEndWith(
      "-alpha\n+alpha\n\\ No newline at end of file",
    );

    const crlf = await preview("a\r\nb\r\n", "b", "B");
    expect(crlf.changedLines).toEqual({ added: 2, removed: 2, startLine: 1 });
    expect(String(crlf.diff)).toEndWith("@@ -1,2 +1,2 @@\n-a\n-b\n+a\n+B");
    expect(String(crlf.diff)).not.toContain("\r");

    const edges = async (length: number) => {
      const lines = Array.from({ length }, (_, index) => `line ${index}`);
      const content = `${lines.join("\n")}\n`;
      await writeFile(notes, content);
      const result = await patchFiles({
        [notes]: {
          aiderBlocks: [
            { replace: "first\n", search: "line 0\n" },
            { replace: "last\n", search: `line ${length - 1}\n` },
          ],
          expectedSha256: sha256(content),
          patchStrategy: "aider_block",
          preview: true,
        },
      });
      return (result.files as Record<string, Record<string, unknown>>)[notes]!
        .changedLines;
    };
    expect(await edges(70_000)).toMatchObject({ approximate: true });
  } finally {
    delete process.env.AST_MCP_ROOTS;
    delete process.env.AST_MCP_ALLOW_EXTERNAL_ROOTS;
    await rm(folder, { force: true, recursive: true });
  }
});

test("failed preview rendering retains no receipt or expiry timer", async () => {
  const folder = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "ast-mcp-preview-failure-")),
  );
  const target = path.join(folder, "value.txt");
  const original = "first\nkeep\nlast\n";
  await mkdir(path.join(folder, ".git"));
  await writeFile(
    path.join(folder, "ast-mcp.toml"),
    'version = 2\n[[paths]]\nid = "workspace"\npath = "."\npolicies = { read = "allow", write = "allow" }\n',
  );
  await writeFile(target, original);
  const time = createMockTime();
  const before = time.pending();
  const render = spyOn(
    DiffMatchPatch.prototype,
    "diff_main",
  ).mockImplementationOnce(() => {
    throw new Error("diff rendering failed");
  });
  try {
    await expect(
      withConfig(hermeticConfig(folder), () =>
        patchFiles({
          [target]: {
            aiderBlocks: [
              { search: "first", replace: "one" },
              { search: "last", replace: "two" },
            ],
            patchStrategy: "aider_block",
            expectedSha256: sha256(original),
            preview: true,
            diff: true,
          },
        }),
      ),
    ).rejects.toThrow("diff rendering failed");
    expect(time.pending()).toBe(before);
  } finally {
    render.mockRestore();
    await rm(folder, { recursive: true, force: true });
  }
});

test("lineHunks skips equal repeated spans without losing CRLF or EOF", () => {
  expect(
    lineHunks(
      "repeat\nrepeat\na\r\nkeep\nlast",
      "repeat\nrepeat\na\nkeep\nlast\n",
    ),
  ).toEqual({
    approximate: false,
    hunks: [
      { beforeStart: 2, afterStart: 2, removed: ["a\r\n"], added: ["a\n"] },
      { beforeStart: 4, afterStart: 4, removed: ["last"], added: ["last\n"] },
    ],
  });
  expect(lineHunks("x\nx\n", "x\n")).toMatchObject({
    hunks: [{ beforeStart: 1, removed: ["x\n"], added: [] }],
  });
});

test("lineHunks is exact within its budget and approximate past it", () => {
  const lines = Array.from({ length: 30_000 }, (_, index) => `line ${index}\n`);
  const after = ["first\n", ...lines.slice(1, -1), "last\n"].join("");
  const exact = lineHunks(lines.join(""), after, Number.POSITIVE_INFINITY);
  expect(exact.approximate).toBe(false);
  expect(
    exact.hunks.map((hunk) => [hunk.removed.length, hunk.added.length]),
  ).toEqual([
    [1, 1],
    [1, 1],
  ]);

  const expired = lineHunks("a\nb\nc\n", "x\nb\ny\n", -1);
  expect(expired.approximate).toBe(true);
  expect(expired.hunks).toHaveLength(1);

  expect(lineHunks("a\nb\n", "c\nd\n", -1)).toEqual({
    approximate: false,
    hunks: [
      {
        added: ["c\n", "d\n"],
        afterStart: 0,
        beforeStart: 0,
        removed: ["a\n", "b\n"],
      },
    ],
  });
});
