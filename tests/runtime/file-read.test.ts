import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { ParserWorkerPool } from "../../src/intelligence/parser";
import {
  hashFilesSafely,
  readFileSafely,
  readFilesSafely,
} from "../../src/runtime/file-read";

const folders: string[] = [];
const repositoryRoot = path.resolve(import.meta.dir, "../..");

function sha256(content: string | Buffer) {
  return createHash("sha256").update(content).digest("hex");
}

async function temporaryFolder() {
  const folder = await mkdtemp(path.join(repositoryRoot, ".tmp-file-read-"));
  folders.push(folder);
  return folder;
}

afterEach(async () => {
  await Promise.all(
    folders
      .splice(0)
      .map((folder) => rm(folder, { force: true, recursive: true })),
  );
});

test("file_read batches bounded slices with a streaming whole-file hash", async () => {
  const folder = await temporaryFolder();
  const firstPath = path.join(folder, "first.xml");
  const secondPath = path.join(folder, "second.txt");
  const first = "zero\none\ntwo\nthree\n";
  const second = "alpha\nbeta\n";
  await Promise.all([
    writeFile(firstPath, first),
    writeFile(secondPath, second),
  ]);

  const results = await readFilesSafely([
    { filePath: firstPath, lines: [1, 3] },
    { filePath: secondPath },
  ]);

  expect(results).toHaveLength(2);
  expect(results[0]).toMatchObject({
    status: "fulfilled",
    value: {
      content: "one\ntwo\n",
      hasMore: true,
      lines: { requested: [1, 3], returned: [1, 3] },
      sha256: sha256(first),
      size: Buffer.byteLength(first),
      truncated: false,
    },
  });
  expect(results[1]).toMatchObject({
    status: "fulfilled",
    value: {
      content: second,
      hasMore: false,
      lines: { requested: [0, 100], returned: [0, 2] },
      sha256: sha256(second),
      size: Buffer.byteLength(second),
      truncated: false,
    },
  });
});

test("file_read lets the agent select AST or text mode", async () => {
  const folder = await temporaryFolder();
  const filePath = path.join(folder, "value.ts");
  await writeFile(
    filePath,
    "export const value = 1;\nexport function helper() { return value; }\n",
  );

  const automatic = await readFileSafely({ filePath });
  expect(automatic.resolvedMode).toBe("ast");
  expect(automatic.ast).toBeDefined();

  const selected = await readFileSafely({
    filePath,
    mode: "ast",
    symbols: ["value", "missing"],
  });
  expect(selected.ast).toMatchObject({
    schema: "ast-mcp.source-read.v1",
    unmatched: ["missing"],
  });
  expect(JSON.stringify(selected.ast)).toContain("value = 1");
  expect(JSON.stringify(selected.ast)).not.toContain("function helper");

  const text = await readFileSafely({ filePath, mode: "text" });
  expect(text.resolvedMode).toBe("text");
  expect(text.content).toContain("export const value = 1");
});

test("file_read omits capabilities by default and includes them only on request", async () => {
  const folder = await temporaryFolder();
  const filePath = path.join(folder, "value.ts");
  const content = "export const value = 1;\n";
  await writeFile(filePath, content);

  const lean = await readFileSafely({ filePath });
  expect("capabilities" in lean).toBeFalse();
  expect(lean.sha256).toBe(sha256(content));
  expect(lean.content).toContain("value");
  expect(lean.resolvedMode).toBe("ast");

  const withCapabilities = await readFileSafely({
    filePath,
    includeCapabilities: true,
  });
  expect(withCapabilities.capabilities).toMatchObject({
    kind: "source",
    language: "typescript",
    parseStatus: "parseable",
  });
  expect(Object.keys(withCapabilities).sort()).toEqual(
    [
      "ast",
      "capabilities",
      "content",
      "filePath",
      "hasMore",
      "lines",
      "requestedMode",
      "resolvedMode",
      "sha256",
      "size",
      "truncated",
    ].sort(),
  );

  const text = await readFileSafely({ filePath, mode: "text" });
  expect(text.resolvedMode).toBe("text");
  expect("capabilities" in text).toBeFalse();
  expect(text.content).toBe(content);

  const textWithCapabilities = await readFileSafely({
    filePath,
    includeCapabilities: true,
    mode: "text",
  });
  expect(textWithCapabilities.capabilities?.kind).toBe("source");
});

test("file_hash streams AST-capable files without returning content", async () => {
  const folder = await temporaryFolder();
  const filePath = path.join(folder, "value.ts");
  const content = "export const value = 1;\n";
  await writeFile(filePath, content);

  const [result] = await hashFilesSafely([filePath]);

  expect(result).toEqual({
    status: "fulfilled",
    value: {
      filePath,
      sha256: sha256(content),
      size: Buffer.byteLength(content),
    },
  });
});

test("file_read caps a giant line without buffering the whole file", async () => {
  const folder = await temporaryFolder();
  const filePath = path.join(folder, "giant.xml");
  const content = Buffer.alloc(2 * 1024 * 1024, 97);
  await writeFile(filePath, content);

  const result = await readFileSafely({
    filePath,
    lines: [0, 1],
    maxBytes: 1024,
  });

  expect(Buffer.byteLength(result.content)).toBe(1024);
  expect(result.content).toBe("a".repeat(1024));
  expect(result.hasMore).toBeTrue();
  expect(result.truncated).toBeTrue();
  expect(result.sha256).toBe(sha256(content));
  expect(result.size).toBe(content.byteLength);
});

test("file_read rejects unbounded requests before opening content", async () => {
  const folder = await temporaryFolder();
  const filePath = path.join(folder, "value.xml");
  await writeFile(filePath, "value\n");

  await expect(
    readFileSafely({ filePath, lines: [0, 1000] }),
  ).resolves.toMatchObject({ resolvedMode: "text" });
  const results = await readFilesSafely([
    { filePath, lines: [0, 1001] },
    { filePath, lines: [4, 2] },
    { filePath, maxBytes: 1024 * 1024 + 1 },
  ]);
  expect(results).toMatchObject([
    {
      status: "rejected",
      error: {
        details: { stage: "read", reason: "line_limit", maxLines: 1000 },
        suggestedNextCall: "file_read",
      },
    },
    {
      status: "rejected",
      error: { details: { stage: "read", reason: "line_range_invalid" } },
    },
    {
      status: "rejected",
      error: {
        details: { stage: "read", reason: "byte_limit", maxBytes: 1024 * 1024 },
      },
    },
  ]);
  await expect(readFileSafely({ filePath, lines: [0, 1001] })).rejects.toThrow(
    "capped at 1000 lines",
  );
  await expect(
    readFileSafely({ filePath, maxBytes: 1024 * 1024 + 1 }),
  ).rejects.toThrow("maxBytes must be between");
  await expect(readFilesSafely([])).rejects.toThrow(
    "requires between 1 and 50 files",
  );
});

test("file_read batch returns per-item outcomes when one path is missing", async () => {
  const folder = await temporaryFolder();
  const firstPath = path.join(folder, "first.txt");
  const missingPath = path.join(folder, "missing.txt");
  const thirdPath = path.join(folder, "third.txt");
  await Promise.all([
    writeFile(firstPath, "one\n"),
    writeFile(thirdPath, "three\n"),
  ]);

  const results = await readFilesSafely([
    { filePath: firstPath, mode: "text" },
    { filePath: missingPath, mode: "text" },
    { filePath: thirdPath, mode: "text" },
  ]);

  expect(results).toHaveLength(3);
  expect(results[0]).toMatchObject({
    status: "fulfilled",
    value: { content: "one\n", sha256: sha256("one\n") },
  });
  expect(results[1]).toMatchObject({
    status: "rejected",
    error: { message: expect.stringContaining("missing.txt") },
  });
  expect(results[2]).toMatchObject({
    status: "fulfilled",
    value: { content: "three\n", sha256: sha256("three\n") },
  });
});

test("file_read batch abort rejects the whole batch", async () => {
  const folder = await temporaryFolder();
  const filePath = path.join(folder, "value.txt");
  await writeFile(filePath, "value\n");
  const controller = new AbortController();
  const failure = new Error("cancelled batch");
  controller.abort(failure);

  await expect(
    readFilesSafely(
      [
        { filePath, mode: "text" },
        { filePath, mode: "text" },
      ],
      {
        signal: controller.signal,
      },
    ),
  ).rejects.toBe(failure);
});

test("file_hash batch returns per-item outcomes when one path is missing", async () => {
  const folder = await temporaryFolder();
  const firstPath = path.join(folder, "first.txt");
  const missingPath = path.join(folder, "missing.txt");
  const thirdPath = path.join(folder, "third.txt");
  await Promise.all([
    writeFile(firstPath, "one\n"),
    writeFile(thirdPath, "three\n"),
  ]);

  const results = await hashFilesSafely([firstPath, missingPath, thirdPath]);

  expect(results).toHaveLength(3);
  expect(results[0]).toMatchObject({
    status: "fulfilled",
    value: { sha256: sha256("one\n") },
  });
  expect(results[1]).toMatchObject({ status: "rejected" });
  expect(results[2]).toMatchObject({
    status: "fulfilled",
    value: { sha256: sha256("three\n") },
  });
});

test("AST, capabilities, size and digest share the bytes supplied to the parser", async () => {
  const filePath = path.join(await temporaryFolder(), "snapshot.ts");
  const source = "export const before = 1;";
  await writeFile(filePath, source);
  const original = ParserWorkerPool.prototype.parse;
  const parse = spyOn(ParserWorkerPool.prototype, "parse").mockImplementation(
    async function (this: ParserWorkerPool, request, options) {
      await writeFile(filePath, "export const after = 100;");
      return original.call(this, request, options);
    },
  );
  try {
    const result = await readFileSafely({
      filePath,
      mode: "ast",
      includeCapabilities: true,
    });
    expect(result.sha256).toBe(sha256(source));
    expect(result.content).toContain("before");
    expect(result.capabilities?.size).toBe(Buffer.byteLength(source));
    expect(parse).toHaveBeenCalledTimes(1);
  } finally {
    parse.mockRestore();
  }
});

test("match windows skip giant lines, count the tail and hash every byte", async () => {
  const filePath = path.join(await temporaryFolder(), "window.txt");
  const giant = "x".repeat(4 * 1024 * 1024);
  const source = giant + "\nα\r\nhit😀hit\r\n" + giant + "\nlast";
  await writeFile(filePath, source);
  const result = await readFileSafely({
    filePath,
    mode: "text",
    lines: [1, 3],
    match: { pattern: "hit", contextLines: 1, maxMatches: 1 },
  });
  expect(result).toMatchObject({
    content: "α\r\nhit😀hit\r\n",
    lines: { requested: [1, 3], returned: [1, 2] },
    matches: [{ column: 1, line: 3, text: "hit😀hit" }],
    truncated: true,
    sha256: sha256(source),
  });
  const all = await readFileSafely({
    filePath,
    mode: "text",
    maxBytes: 128,
    match: { pattern: "hit", maxMatches: 1 },
  });
  expect(all.lines.requested).toEqual([0, 5]);
  expect(all.sha256).toBe(sha256(source));
});

test("literal spill spans split UTF-8 and regex anchors apply only to the whole line", async () => {
  const filePath = path.join(await temporaryFolder(), "split.txt");
  const source = "x".repeat(1024 * 1024 - 3) + "a😀b\r\nlast";
  await writeFile(filePath, source);
  const read = (pattern: string, regex = false) =>
    readFileSafely({
      filePath,
      mode: "text",
      maxBytes: 96,
      match: { pattern, regex },
    });
  expect(await read("a😀b")).toMatchObject({ truncated: true, matches: [] });
  expect(await read("^b|^last$", true)).toMatchObject({
    truncated: false,
    content: "last",
    matches: [{ line: 2, column: 1, text: "last" }],
  });
});

test("capped match reads count but never decode skipped or post-demand tail bytes", async () => {
  const filePath = path.join(await temporaryFolder(), "tail.txt");
  const source = "hit hit\r\n" + "x".repeat(4 * 1024 * 1024) + "\nlast";
  await writeFile(filePath, source);
  const decode = spyOn(TextDecoder.prototype, "decode");
  try {
    const result = await readFileSafely({
      filePath,
      mode: "text",
      match: { pattern: "hit", maxMatches: 1 },
    });
    const tail = decode.mock.calls.filter(
      ([view]) => view && view.byteLength > 1024,
    );
    expect(tail).toHaveLength(0);
    expect(result.lines.requested).toEqual([0, 3]);
    expect(result.sha256).toBe(sha256(source));
  } finally {
    decode.mockRestore();
  }
});

test("range byte limits do not split UTF-8 or expand malformed input past the cap", async () => {
  const filePath = path.join(await temporaryFolder(), "utf8.txt");
  for (const input of [Buffer.from("a😀b"), Buffer.from([97, 255, 98])]) {
    await writeFile(filePath, input);
    const result = await readFileSafely({
      filePath,
      mode: "text",
      maxBytes: 2,
    });
    expect(result).toMatchObject({
      content: "a",
      truncated: true,
      sha256: sha256(input),
    });
  }
});

test("oversized literal nonmatches invalidate older context until the gap leaves the window", async () => {
  const filePath = path.join(await temporaryFolder(), "spill.txt");
  const prefix = "a\nb\n" + "x".repeat(129) + "\nz\n";
  const read = async (suffix: string) => {
    const source = prefix + suffix;
    await writeFile(filePath, source);
    const result = await readFileSafely({
      filePath,
      mode: "text",
      maxBytes: 128,
      match: { pattern: "hit", contextLines: 2 },
    });
    expect(result.sha256).toBe(sha256(source));
    return result;
  };
  expect(await read("hit\n")).toMatchObject({
    content: "",
    lines: { returned: [] },
    matches: [],
    truncated: true,
    hasMore: true,
  });
  expect(await read("w\nhit\n")).toMatchObject({
    content: "z\nw\nhit\n",
    lines: { returned: [3, 4, 5] },
    matches: [{ line: 6, column: 1, text: "hit" }],
    truncated: false,
    hasMore: false,
  });
});
