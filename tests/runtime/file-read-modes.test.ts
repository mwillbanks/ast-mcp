import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { currentConfig, withConfig } from "../../src/config";
import { ParserWorkerPool } from "../../src/intelligence/parser";
import {
  WorkspaceRegistry,
  withWorkspaceContext,
} from "../../src/intelligence/workspace";
import { inspectFileCapabilities } from "../../src/runtime/file-capabilities";
import {
  hashFilesSafely,
  historicalCapabilities,
  inspectWorkspaceFileCapabilitiesSafely,
  readFileSafely,
  readFilesSafely,
  FILE_READ_MAX_BYTES,
} from "../../src/runtime/file-read";
import { hermeticConfig } from "../support/hermetic-config";

test("read modes reject unavailable AST access, oversized documents and invalid bounds", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-modes-"));
  try {
    const text = path.join(root, "value.txt");
    const document = path.join(root, "large.json");
    await writeFile(text, "value");
    await writeFile(
      document,
      JSON.stringify({ value: "x".repeat(FILE_READ_MAX_BYTES) }),
    );
    await withConfig(hermeticConfig(root), async () => {
      await expect(
        readFileSafely({ filePath: text, mode: "ast" }),
      ).rejects.toMatchObject({ code: "read_mode_unavailable" });
      const unavailable = await readFileSafely({
        filePath: text,
        mode: "ast",
      }).catch((error: unknown) => error);
      expect(unavailable).toMatchObject({
        code: "read_mode_unavailable",
        details: { capabilities: { kind: "text" } },
      });
      await expect(
        readFileSafely({ filePath: document, mode: "ast" }),
      ).rejects.toMatchObject({ code: "document_source_too_large" });
      for (const lines of [
        [-1, 2],
        [1, 1],
        [0, 1.5],
      ] as [number, number][]) {
        await expect(
          readFileSafely({ filePath: text, mode: "text", lines }),
        ).rejects.toThrow("file_read line");
      }
      for (const paths of [[], Array(51).fill(text)])
        await expect(hashFilesSafely(paths)).rejects.toThrow(
          "requires between",
        );
      await expect(
        readFileSafely({ filePath: root, mode: "text" }),
      ).rejects.toThrow("Not a regular file");
      const capabilities = await inspectFileCapabilities(
        text,
        "unsupported-language",
      );
      expect(capabilities.parseStatus).toBe("unsupported");
      const invalidSource = path.join(root, "invalid.ts");
      await writeFile(invalidSource, "export const = ;");
      expect(await inspectFileCapabilities(invalidSource)).toMatchObject({
        parseStatus: "invalid",
        parseErrorCount: expect.any(Number),
      });
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("historical capabilities preserve parse failures, binary classification and policy intersections", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "ast-mcp-historical-capabilities-"),
  );
  try {
    await withConfig(hermeticConfig(root), async () => {
      const json = path.join(root, "value.json");
      expect(
        await historicalCapabilities(json, Buffer.from("{")),
      ).toMatchObject({
        kind: "document",
        parseStatus: "invalid",
        parseErrorCount: 1,
        intrinsic: { patch: [], read: ["text"], search: [] },
      });
      expect(
        await historicalCapabilities(json, Buffer.from([0, 1])),
      ).toMatchObject({ kind: "binary", intrinsic: { read: [] } });
      expect(
        await historicalCapabilities(
          path.join(root, "value.ts"),
          Buffer.from("const a=1;"),
          "typescript",
        ),
      ).toMatchObject({
        kind: "source",
        parseStatus: "unsupported",
        language: "typescript",
        intrinsic: { read: ["text"] },
      });
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("historical reads and hashes use committed bytes after the working file changes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-history-"));
  const git = (args: string[]) => {
    const result = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  try {
    git(["init", "-q"]);
    const file = path.join(root, "value.json");
    await writeFile(file, '{"version":1}\n');
    git(["add", "value.json"]);
    git(["commit", "-qm", "fixture"]);
    const oid = git(["rev-parse", "HEAD"]);
    await writeFile(file, '{"version":2}\n');
    await withConfig(hermeticConfig(root), async () => {
      const registry = new WorkspaceRegistry();
      const workspace = await registry.open({
        directory: root,
        configurationGeneration: (await currentConfig()).generation,
        revision: { kind: "commit", oid },
        storage: { kind: "explicit", path: path.join(root, "storage") },
      });
      await withWorkspaceContext(workspace, async () => {
        const [capabilities] = await inspectWorkspaceFileCapabilitiesSafely([
          file,
        ]);
        expect(capabilities).toMatchObject({
          status: "fulfilled",
          value: {
            filePath: "value.json",
            kind: "document",
            parseStatus: "parseable",
            effective: { patch: [] },
          },
        });
        const ast = await readFileSafely({ filePath: file, mode: "ast" });
        expect(ast.ast).toMatchObject({
          values: [{ selector: "", value: { version: 1 } }],
        });
        expect("capabilities" in ast).toBeFalse();
        expect(ast.filePath).toBe("value.json");
        const astWithCapabilities = await readFileSafely({
          filePath: file,
          includeCapabilities: true,
          mode: "ast",
        });
        expect(astWithCapabilities.capabilities).toMatchObject({
          filePath: "value.json",
          kind: "document",
          parseStatus: "parseable",
        });
        const text = await readFileSafely({ filePath: file, mode: "text" });
        expect(text.content).toBe('{"version":1}\n');
        expect("capabilities" in text).toBeFalse();
        expect(text.filePath).toBe("value.json");
        expect((await hashFilesSafely([file]))[0]).toMatchObject({
          status: "fulfilled",
          value: { filePath: "value.json", sha256: text.sha256 },
        });
      });
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("explicit text reads honor the configured read-mode gate without inspection", async () => {
  const excluded = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-gate-"));
  const allowed = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-lean-"));
  try {
    const excludedFile = path.join(excluded, "value.ts");
    const allowedFile = path.join(allowed, "value.ts");
    const content = "export const value = 1;\n";
    await Promise.all([
      writeFile(excludedFile, content),
      writeFile(allowedFile, content),
      writeFile(
        path.join(excluded, "ast-mcp.toml"),
        ["version = 2", "", "[files.read]", 'modes = ["ast"]', ""].join("\n"),
      ),
    ]);
    const parse = spyOn(ParserWorkerPool.prototype, "parse");
    try {
      await withConfig(hermeticConfig(excluded), async () => {
        await expect(
          readFileSafely({ filePath: excludedFile, mode: "text" }),
        ).rejects.toMatchObject({
          code: "read_mode_unavailable",
          retryable: true,
          suggestedNextCall: "file_capabilities",
        });
      });
      expect(parse).not.toHaveBeenCalled();
      await withConfig(hermeticConfig(allowed), async () => {
        const lean = await readFileSafely({
          filePath: allowedFile,
          mode: "text",
        });
        expect(lean.resolvedMode).toBe("text");
        expect(lean.content).toBe(content);
        expect("capabilities" in lean).toBeFalse();
      });
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  } finally {
    await Promise.all([
      rm(excluded, { force: true, recursive: true }),
      rm(allowed, { force: true, recursive: true }),
    ]);
  }
});

test("match-lines returns every hit in a >128KB file with exact line/column", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-match-"));
  try {
    const lines: string[] = [];
    for (let i = 0; i < 3000; i++) lines.push(`line ${i} ${"x".repeat(48)}`);
    lines[7] = "aaNEEDLEbb NEEDLEcc";
    lines[2999] = "NEEDLE at end";
    const content = lines.join("\n") + "\n";
    expect(Buffer.byteLength(content)).toBeGreaterThan(128 * 1024);
    const filePath = path.join(root, "large.txt");
    await writeFile(filePath, content);
    await withConfig(hermeticConfig(root), async () => {
      const result = await readFileSafely({
        filePath,
        mode: "text",
        match: { pattern: "NEEDLE" },
      });
      expect(result.matches).toEqual([
        { line: 8, column: 3, text: "aaNEEDLEbb NEEDLEcc" },
        { line: 8, column: 12, text: "aaNEEDLEbb NEEDLEcc" },
        { line: 3000, column: 1, text: "NEEDLE at end" },
      ]);
      expect(result.content).toBe("aaNEEDLEbb NEEDLEcc\nNEEDLE at end\n");
      expect(result.truncated).toBe(false);
      expect(result.hasMore).toBe(false);
      expect(result.sha256).toBe(
        createHash("sha256").update(content).digest("hex"),
      );
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("match-lines with zero hits returns empty matches without error", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-match-"));
  try {
    const filePath = path.join(root, "value.txt");
    await writeFile(filePath, "alpha\nbeta\n");
    await withConfig(hermeticConfig(root), async () => {
      const result = await readFileSafely({
        filePath,
        mode: "text",
        match: { pattern: "absent", contextLines: 2 },
      });
      expect(result.matches).toEqual([]);
      expect(result.content).toBe("");
      expect(result.truncated).toBe(false);
      expect(result.hasMore).toBe(false);
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("match-lines context lines are emitted once when windows overlap", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-match-"));
  try {
    const filePath = path.join(root, "value.txt");
    await writeFile(
      filePath,
      [
        "alpha",
        "beta",
        "hit one",
        "middle",
        "hit two",
        "middle two",
        "tail",
      ].join("\n") + "\n",
    );
    await withConfig(hermeticConfig(root), async () => {
      const result = await readFileSafely({
        filePath,
        mode: "text",
        match: { pattern: "hit", contextLines: 1 },
      });
      expect(result.matches).toEqual([
        { line: 3, column: 1, text: "hit one" },
        { line: 5, column: 1, text: "hit two" },
      ]);
      expect(result.content).toBe(
        "beta\nhit one\nmiddle\nhit two\nmiddle two\n",
      );
      expect(result.content.split("middle\n")).toHaveLength(2);
      expect(result.truncated).toBe(false);
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("match-lines invalid regex rejects with invalid_pattern naming literal mode", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-match-"));
  try {
    const filePath = path.join(root, "value.txt");
    await writeFile(filePath, "alpha\n");
    await withConfig(hermeticConfig(root), async () => {
      await expect(
        readFileSafely({
          filePath,
          mode: "text",
          match: { pattern: "(", regex: true },
        }),
      ).rejects.toMatchObject({
        code: "invalid_pattern",
        suggestedNextCall: expect.stringContaining("literal"),
      });
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("match-lines limits bite with truncated:true at maxMatches and byte cap", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-match-"));
  try {
    const filePath = path.join(root, "value.txt");
    await writeFile(filePath, "hit 1\nhit 2\nhit 3\nhit 4\nhit 5\n");
    await withConfig(hermeticConfig(root), async () => {
      const capped = await readFileSafely({
        filePath,
        mode: "text",
        match: { pattern: "hit", maxMatches: 2 },
      });
      expect(capped.matches).toHaveLength(2);
      expect(capped.truncated).toBe(true);
      expect(capped.content).toBe("hit 1\nhit 2\n");
      const byteCapped = await readFileSafely({
        filePath,
        mode: "text",
        maxBytes: 12,
        match: { pattern: "hit" },
      });
      expect(byteCapped.truncated).toBe(true);
      expect(Buffer.byteLength(byteCapped.content)).toBeLessThanOrEqual(12);
      expect(byteCapped.sha256).toBe(
        createHash("sha256")
          .update("hit 1\nhit 2\nhit 3\nhit 4\nhit 5\n")
          .digest("hex"),
      );
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("match-lines dense single-line output stays within the byte budget", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-match-"));
  try {
    const dense = path.join(root, "dense.txt");
    const big = path.join(root, "big.txt");
    await writeFile(dense, "a".repeat(2000) + "\n");
    await writeFile(big, "a".repeat(1024 * 1024));
    await withConfig(hermeticConfig(root), async () => {
      const capped = await readFileSafely({
        filePath: dense,
        mode: "text",
        maxBytes: 5000,
        match: { pattern: "a" },
      });
      expect(capped.truncated).toBe(true);
      expect(capped.matches?.length).toBe(1);
      const cappedMatchBytes = (capped.matches ?? []).reduce(
        (total, match) => total + Buffer.byteLength(match.text),
        0,
      );
      expect(
        Buffer.byteLength(capped.content) + cappedMatchBytes,
      ).toBeLessThanOrEqual(5000);
      const bigResult = await readFileSafely({
        filePath: big,
        mode: "text",
        match: { pattern: "a" },
      });
      expect(bigResult.truncated).toBe(true);
      expect(bigResult.matches?.length).toBeLessThanOrEqual(1);
      const bigMatchBytes = (bigResult.matches ?? []).reduce(
        (total, match) => total + Buffer.byteLength(match.text),
        0,
      );
      expect(
        Buffer.byteLength(bigResult.content) + bigMatchBytes,
      ).toBeLessThanOrEqual(FILE_READ_MAX_BYTES);
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("match-lines honors case-insensitive literal, regex mode and lines bounds", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-match-"));
  try {
    const filePath = path.join(root, "value.txt");
    await writeFile(
      filePath,
      [
        "zero",
        "one",
        "hit at two",
        "Value = NEEDLE_42",
        "value needle_7",
        "five",
        "six",
        "hit at seven",
        "eight",
        "nine",
      ].join("\n") + "\n",
    );
    await withConfig(hermeticConfig(root), async () => {
      const insensitive = await readFileSafely({
        filePath,
        mode: "text",
        match: { pattern: "needle", caseSensitive: false },
      });
      expect(insensitive.matches).toEqual([
        { line: 4, column: 9, text: "Value = NEEDLE_42" },
        { line: 5, column: 7, text: "value needle_7" },
      ]);
      const regex = await readFileSafely({
        filePath,
        mode: "text",
        match: { pattern: "NEEDLE_\\d+", regex: true },
      });
      expect(regex.matches).toEqual([
        { line: 4, column: 9, text: "Value = NEEDLE_42" },
      ]);
      const bounded = await readFileSafely({
        filePath,
        mode: "text",
        lines: [5, 10],
        match: { pattern: "hit" },
      });
      expect(bounded.matches).toEqual([
        { line: 8, column: 1, text: "hit at seven" },
      ]);
      expect(bounded.content).toBe("hit at seven\n");
      expect(bounded.lines.requested).toEqual([5, 10]);
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("match-lines reports actual emitted lines and honest exact-cap truncation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-match-"));
  try {
    const filePath = path.join(root, "value.txt");
    await writeFile(filePath, "hit one\nmiss\nmiss\nhit two\n");
    await withConfig(hermeticConfig(root), async () => {
      const result = await readFileSafely({
        filePath,
        mode: "text",
        match: { pattern: "hit", maxMatches: 2 },
      });
      expect(result.matches).toHaveLength(2);
      expect(result.truncated).toBe(false);
      expect(result.hasMore).toBe(false);
      expect(result.lines.returned).toEqual([0, 3]);
      const overCap = await readFileSafely({
        filePath,
        mode: "text",
        match: { pattern: "hit", maxMatches: 1 },
      });
      expect(overCap.matches).toHaveLength(1);
      expect(overCap.truncated).toBe(true);
      expect(overCap.content).toBe("hit one\n");
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("match-lines dense short lines stay bounded by the charged byte budget", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-match-"));
  try {
    const filePath = path.join(root, "dense.txt");
    await writeFile(filePath, "a\n".repeat(50_000));
    await withConfig(hermeticConfig(root), async () => {
      const result = await readFileSafely({
        filePath,
        mode: "text",
        match: { pattern: "a" },
      });
      expect(result.truncated).toBe(true);
      expect(result.hasMore).toBe(true);
      expect(result.matches?.length).toBeGreaterThan(0);
      expect(result.matches?.length).toBeLessThan(50_000);
      const charged =
        Buffer.byteLength(result.content) +
        (result.matches ?? []).reduce(
          (total, match) => total + Buffer.byteLength(match.text) + 64,
          0,
        );
      expect(charged).toBeLessThanOrEqual(FILE_READ_MAX_BYTES);
      expect(JSON.stringify(result.matches).length).toBeLessThanOrEqual(
        FILE_READ_MAX_BYTES,
      );
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("match-lines case-insensitive columns are UTF-16 indices after İ", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-match-"));
  try {
    const filePath = path.join(root, "value.txt");
    await writeFile(filePath, "İ NEEDLE\n");
    await withConfig(hermeticConfig(root), async () => {
      const result = await readFileSafely({
        filePath,
        mode: "text",
        match: { pattern: "needle", caseSensitive: false },
      });
      expect(result.matches).toEqual([
        { line: 1, column: 3, text: "İ NEEDLE" },
      ]);
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("match-lines rejects catastrophic regexes and match with mode ast", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-match-"));
  try {
    const filePath = path.join(root, "value.txt");
    await writeFile(filePath, "aaaaaaaaaaaa\nababa\n");
    await withConfig(hermeticConfig(root), async () => {
      for (const pattern of ["(a+)+$", "(\\d+\\s?)*", "((a)+)+"])
        await expect(
          readFileSafely({
            filePath,
            mode: "text",
            match: { pattern, regex: true },
          }),
        ).rejects.toMatchObject({
          code: "invalid_pattern",
          retryable: false,
          suggestedNextCall: expect.stringContaining("literal"),
        });
      const safe = await readFileSafely({
        filePath,
        mode: "text",
        match: { pattern: "(ab)+", regex: true },
      });
      expect(safe.matches).toEqual([{ line: 2, column: 1, text: "ababa" }]);
      await expect(
        readFileSafely({
          filePath,
          mode: "ast",
          match: { pattern: "a" },
        }),
      ).rejects.toMatchObject({
        code: "invalid_request",
        retryable: false,
      });
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("settled batch items retain retryable from read_mode_unavailable", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-read-match-"));
  try {
    const first = path.join(root, "first.txt");
    const second = path.join(root, "second.txt");
    await Promise.all([
      writeFile(first, "alpha\n"),
      writeFile(second, "beta\n"),
    ]);
    await withConfig(hermeticConfig(root), async () => {
      const results = await readFilesSafely([
        { filePath: first, mode: "ast" },
        { filePath: second, mode: "text" },
      ]);
      expect(results[0]).toMatchObject({
        status: "rejected",
        error: {
          code: "read_mode_unavailable",
          retryable: true,
          suggestedNextCall: "file_capabilities",
        },
      });
      expect(results[1]).toMatchObject({ status: "fulfilled" });
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
