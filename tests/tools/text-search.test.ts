import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { McpServer, ServerContext } from "@modelcontextprotocol/server";

import { withConfig } from "../../src/config";
import { TextSearchDataSchema } from "../../src/tools/intelligence-output.ts";
import registerTextSearch from "../../src/tools/text-search";
import { hermeticConfig } from "../support/hermetic-config";

type Reply = {
  isError?: boolean;
  content: Array<{ text: string }>;
  structuredContent: {
    data: {
      cursor?: string;
      exhaustive: boolean;
      generation: string | null;
      items: Array<{
        path: string;
        line: number;
        column: number;
        text: string;
      }>;
      repository: string | null;
      revision: string | null;
      scan: {
        candidates: number;
        eligible: number;
        exhaustive: boolean;
        omitted: Record<string, number> | 0;
        parsed: number;
        paths?: Record<string, string[]>;
        truncated: boolean;
      };
      suggestedNextCall?: string;
      total: number;
      truncated: boolean;
      workspace: string | null;
    };
    error?: { code: string; message: string };
  };
};

function harness(root: string) {
  const handlers = new Map<
    string,
    (input: Record<string, unknown>, context: ServerContext) => Promise<Reply>
  >();
  const server = {
    async close() {},
    registerTool(name: string, _definition: unknown, handler: never) {
      handlers.set(name, handler);
    },
  };
  registerTextSearch(server as unknown as McpServer, async (_args, operation) =>
    withConfig(hermeticConfig(root), operation),
  );
  return {
    close: () => server.close(),
    call: (name: string, input: Record<string, unknown> = {}) =>
      handlers.get(name)!({ root, ...input }, {} as ServerContext),
  };
}

test("literal hits in a >128KB file return in one call with exact line/column and repo-relative paths", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-text-search-big-"));
  const api = harness(root);
  try {
    const lines = Array.from(
      { length: 6000 },
      () => "// padding line with enough text to pass the cap",
    );
    lines[10] = "const a = 30_000;";
    lines[3000] = "  return 30_000 + 1;";
    lines[5998] = "30_000;30_000";
    lines[5999] = "x = 30_000";
    const source = lines.join("\n") + "\n";
    expect(Buffer.byteLength(source)).toBeGreaterThan(128 * 1024);
    await writeFile(path.join(root, "big.ts"), source);
    await mkdir(path.join(root, "src", "deep"), { recursive: true });
    await writeFile(
      path.join(root, "src", "deep", "nested.ts"),
      "export const needle_30_000 = 1;\n",
    );

    const result = await api.call("text_search", {
      paths: ["big.ts"],
      pattern: "30_000",
    });
    expect(result.isError, JSON.stringify(result)).not.toBeTrue();
    const data = result.structuredContent.data;
    expect(() => TextSearchDataSchema.parse(data)).not.toThrow();
    expect(data.items).toEqual([
      { path: "big.ts", line: 11, column: 11, text: "const a = 30_000;" },
      { path: "big.ts", line: 3001, column: 10, text: "  return 30_000 + 1;" },
      { path: "big.ts", line: 5999, column: 1, text: "30_000;30_000" },
      { path: "big.ts", line: 5999, column: 8, text: "30_000;30_000" },
      { path: "big.ts", line: 6000, column: 5, text: "x = 30_000" },
    ]);
    expect(data).toMatchObject({
      exhaustive: true,
      generation: null,
      repository: null,
      revision: null,
      total: 5,
      truncated: false,
      workspace: null,
      scan: {
        candidates: 1,
        eligible: 1,
        exhaustive: true,
        omitted: 0,
        parsed: 1,
        truncated: false,
      },
    });
    expect(data.scan).not.toHaveProperty("continuation");
    expect(data.cursor).toBeUndefined();
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      total: 5,
      truncated: false,
    });

    const nested = await api.call("text_search", {
      paths: ["src/deep/nested.ts"],
      pattern: "30_000",
    });
    expect(nested.isError, JSON.stringify(nested)).not.toBeTrue();
    expect(nested.structuredContent.data.items).toEqual([
      {
        path: "src/deep/nested.ts",
        line: 1,
        column: 21,
        text: "export const needle_30_000 = 1;",
      },
    ]);
    const itemPath = nested.structuredContent.data.items[0]!.path;
    expect(itemPath).not.toContain("..");
    expect(path.isAbsolute(itemPath)).toBeFalse();
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("regex mode and caseSensitive:false variants behave literally by default", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-text-search-modes-"));
  const api = harness(root);
  try {
    await writeFile(
      path.join(root, "a.ts"),
      [
        "const Foo = 1;",
        "const fooBar = Foo;",
        "FOO",
        "a.b pattern",
        "axb pattern",
        "",
      ].join("\n"),
    );
    const inFile = { paths: ["a.ts"] };

    const literal = await api.call("text_search", {
      ...inFile,
      pattern: "foo",
    });
    expect(literal.isError, JSON.stringify(literal)).not.toBeTrue();
    expect(literal.structuredContent.data.items).toEqual([
      { path: "a.ts", line: 2, column: 7, text: "const fooBar = Foo;" },
    ]);

    const insensitive = await api.call("text_search", {
      ...inFile,
      pattern: "foo",
      caseSensitive: false,
    });
    expect(insensitive.structuredContent.data.items).toEqual([
      { path: "a.ts", line: 1, column: 7, text: "const Foo = 1;" },
      { path: "a.ts", line: 2, column: 7, text: "const fooBar = Foo;" },
      { path: "a.ts", line: 2, column: 16, text: "const fooBar = Foo;" },
      { path: "a.ts", line: 3, column: 1, text: "FOO" },
    ]);

    const regexInsensitive = await api.call("text_search", {
      ...inFile,
      pattern: "f.o",
      regex: true,
      caseSensitive: false,
    });
    expect(regexInsensitive.structuredContent.data.items).toEqual([
      { path: "a.ts", line: 1, column: 7, text: "const Foo = 1;" },
      { path: "a.ts", line: 2, column: 7, text: "const fooBar = Foo;" },
      { path: "a.ts", line: 2, column: 16, text: "const fooBar = Foo;" },
      { path: "a.ts", line: 3, column: 1, text: "FOO" },
    ]);

    const literalDot = await api.call("text_search", {
      ...inFile,
      pattern: "a.b",
    });
    expect(literalDot.structuredContent.data.items).toEqual([
      { path: "a.ts", line: 4, column: 1, text: "a.b pattern" },
    ]);

    const regexDot = await api.call("text_search", {
      ...inFile,
      pattern: "a.b",
      regex: true,
    });
    expect(regexDot.structuredContent.data.items).toEqual([
      { path: "a.ts", line: 4, column: 1, text: "a.b pattern" },
      { path: "a.ts", line: 5, column: 1, text: "axb pattern" },
    ]);
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("binary and over-cap files are omitted by reason with exhaustive:false and no throw", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-text-search-omitted-"));
  const api = harness(root);
  try {
    const big = path.join(root, "big.ts");
    await writeFile(big, "const x = 30_000;\n");
    await truncate(big, 2 * 1024 * 1024 + 1);
    await writeFile(
      path.join(root, "bin.dat"),
      Buffer.concat([
        Buffer.from([0, 1, 2, 3, 255, 254]),
        Buffer.from("30_000"),
        Buffer.from([0, 9, 9]),
      ]),
    );
    await writeFile(
      path.join(root, "ok.ts"),
      "const big = 30_000;\nconst other = 1;\n",
    );

    const result = await api.call("text_search", { pattern: "30_000" });
    expect(result.isError, JSON.stringify(result)).not.toBeTrue();
    const data = result.structuredContent.data;
    expect(data.items).toEqual([
      { path: "ok.ts", line: 1, column: 13, text: "const big = 30_000;" },
    ]);
    expect(data).toMatchObject({
      exhaustive: false,
      truncated: true,
      total: 1,
      scan: {
        candidates: 3,
        eligible: 3,
        exhaustive: false,
        omitted: {
          parsedFacts: 0,
          scanLimit: 0,
          sourceBytes: 0,
          sourceSize: 1,
          unreadable: 0,
          unsupported: 1,
        },
        parsed: 1,
        paths: { sourceSize: ["big.ts"], unsupported: ["bin.dat"] },
        truncated: true,
      },
    });
    expect(data.suggestedNextCall ?? "").toBeTruthy();
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("invalid regex returns invalid_pattern", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-text-search-invalid-"));
  const api = harness(root);
  try {
    await writeFile(path.join(root, "a.ts"), "const a = 1;\n");
    const result = await api.call("text_search", {
      paths: ["a.ts"],
      pattern: "[",
      regex: true,
    });
    expect(result.isError).toBeTrue();
    expect(result.structuredContent.error?.code).toBe("invalid_pattern");
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("match flood truncates with a continuation that returns the remainder", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-text-search-flood-"));
  const api = harness(root);
  try {
    await writeFile(path.join(root, "a.ts"), "hit a1\nhit a2\nhit a3\n");
    await writeFile(path.join(root, "b.ts"), "hit b1\nhit b2\nhit b3\n");

    const first = await api.call("text_search", {
      pattern: "hit",
      maxMatchesTotal: 2,
    });
    expect(first.isError, JSON.stringify(first)).not.toBeTrue();
    const firstData = first.structuredContent.data;
    expect(firstData.items).toEqual([
      { path: "a.ts", line: 1, column: 1, text: "hit a1" },
      { path: "a.ts", line: 2, column: 1, text: "hit a2" },
    ]);
    expect(firstData).toMatchObject({
      exhaustive: false,
      total: 2,
      truncated: true,
    });
    expect(firstData.cursor?.length).toBeGreaterThan(0);
    expect(firstData.scan).not.toHaveProperty("continuation");
    // Page 2 is driven only through the top-level cursor.

    const second = await api.call("text_search", {
      pattern: "hit",
      maxMatchesTotal: 100,
      cursor: firstData.cursor,
    });
    expect(second.isError, JSON.stringify(second)).not.toBeTrue();
    const secondData = second.structuredContent.data;
    expect(secondData.items).toEqual([
      { path: "a.ts", line: 3, column: 1, text: "hit a3" },
      { path: "b.ts", line: 1, column: 1, text: "hit b1" },
      { path: "b.ts", line: 2, column: 1, text: "hit b2" },
      { path: "b.ts", line: 3, column: 1, text: "hit b3" },
    ]);
    expect(secondData).toMatchObject({
      exhaustive: true,
      total: 4,
      truncated: false,
    });
    expect(() => TextSearchDataSchema.parse(firstData)).not.toThrow();
    expect(secondData.cursor).toBeUndefined();
    expect(secondData.scan).not.toHaveProperty("continuation");
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("per-file match cap pages through one file with continuation and no duplicates", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-text-search-per-file-"));
  const api = harness(root);
  try {
    await writeFile(
      path.join(root, "single.ts"),
      "hit 1\nhit 2\nhit 3\nhit 4\nhit 5\n",
    );
    const collected: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const result = await api.call("text_search", {
        paths: ["single.ts"],
        pattern: "hit",
        maxMatchesPerFile: 2,
        ...(cursor ? { cursor } : {}),
      });
      expect(result.isError, JSON.stringify(result)).not.toBeTrue();
      const data = result.structuredContent.data;
      collected.push(...data.items.map((item) => item.text));
      if (!data.cursor) {
        expect(data.cursor).toBeUndefined();
        expect(data).toMatchObject({ exhaustive: true, truncated: false });
        break;
      }
      expect(data).toMatchObject({ exhaustive: false, truncated: true });
      // Drive every page through the top-level cursor only.
      expect(data.scan).not.toHaveProperty("continuation");
      cursor = data.cursor;
      if (page === 4) throw new Error("continuation paging did not terminate");
    }
    expect(collected).toEqual(["hit 1", "hit 2", "hit 3", "hit 4", "hit 5"]);
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("dense long line: output bytes stay bounded and continuation pages the remainder", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-text-search-dense-"));
  const api = harness(root);
  try {
    const segment = "NEEDLE" + "x".repeat(1994);
    const line = segment.repeat(120);
    expect(line.length).toBe(240_000);
    await writeFile(path.join(root, "dense.ts"), line + "\n");

    const first = await api.call("text_search", {
      paths: ["dense.ts"],
      pattern: "NEEDLE",
    });
    expect(first.isError, JSON.stringify(first)).not.toBeTrue();
    const firstData = first.structuredContent.data;
    const serialized = Buffer.byteLength(
      JSON.stringify(first.structuredContent.data),
    );
    expect(serialized).toBeLessThanOrEqual(1024 * 1024 + 8192);
    expect(firstData.items.length).toBeGreaterThanOrEqual(1);
    expect(firstData.items.length).toBeLessThan(120);
    expect(firstData.items.map((item) => item.column)).toEqual([
      1, 2001, 4001, 6001,
    ]);
    expect(firstData).toMatchObject({ exhaustive: false, truncated: true });
    expect(firstData.cursor?.length).toBeGreaterThan(0);
    expect(firstData.scan).not.toHaveProperty("continuation");

    const collected = firstData.items.map((item) => item.column);
    let cursor = firstData.cursor;
    let pages = 1;
    while (cursor) {
      expect(pages).toBeLessThan(40);
      const page = await api.call("text_search", {
        paths: ["dense.ts"],
        pattern: "NEEDLE",
        cursor,
      });
      expect(page.isError, JSON.stringify(page)).not.toBeTrue();
      const data = page.structuredContent.data;
      expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThanOrEqual(
        1024 * 1024 + 8192,
      );
      collected.push(...data.items.map((item) => item.column));
      cursor = data.cursor;
      pages += 1;
      if (!cursor)
        expect(data).toMatchObject({ exhaustive: true, truncated: false });
    }
    expect(collected).toEqual(
      Array.from({ length: 120 }, (_, index) => index * 2000 + 1),
    );
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("single item larger than the byte budget still progresses via continuation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-text-search-huge-line-"));
  const api = harness(root);
  try {
    const line = "NEEDLE" + "x".repeat(1_500_000) + "NEEDLE";
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(2 * 1024 * 1024);
    await writeFile(path.join(root, "huge.ts"), line + "\n");

    const first = await api.call("text_search", {
      paths: ["huge.ts"],
      pattern: "NEEDLE",
    });
    expect(first.isError, JSON.stringify(first)).not.toBeTrue();
    expect(
      first.structuredContent.data.items.map((item) => item.column),
    ).toEqual([1]);
    expect(first.structuredContent.data).toMatchObject({
      exhaustive: false,
      truncated: true,
    });
    const cursor = first.structuredContent.data.cursor;
    expect(cursor?.length).toBeGreaterThan(0);

    const second = await api.call("text_search", {
      paths: ["huge.ts"],
      pattern: "NEEDLE",
      cursor,
    });
    expect(second.isError, JSON.stringify(second)).not.toBeTrue();
    expect(
      second.structuredContent.data.items.map((item) => item.column),
    ).toEqual([1_500_007]);
    expect(second.structuredContent.data).toMatchObject({
      exhaustive: true,
      truncated: false,
    });
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("scan_limit windows continue over the remaining candidates", async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), "ast-text-search-scan-limit-"),
  );
  const api = harness(root);
  try {
    for (const name of ["m1.ts", "m2.ts", "m3.ts"])
      await writeFile(path.join(root, name), "hit\n");
    const first = await api.call("text_search", {
      pattern: "hit",
      scan_limit: 2,
    });
    expect(first.isError, JSON.stringify(first)).not.toBeTrue();
    const firstData = first.structuredContent.data;
    expect(firstData.items.map((item) => item.path)).toEqual([
      "m1.ts",
      "m2.ts",
    ]);
    expect(firstData).toMatchObject({
      exhaustive: false,
      truncated: true,
      scan: {
        parsed: 2,
        omitted: { scanLimit: 1 },
      },
    });
    expect(firstData.scan).not.toHaveProperty("continuation");
    const second = await api.call("text_search", {
      pattern: "hit",
      scan_limit: 2,
      cursor: firstData.cursor,
    });
    expect(second.isError, JSON.stringify(second)).not.toBeTrue();
    expect(
      second.structuredContent.data.items.map((item) => item.path),
    ).toEqual(["m3.ts"]);
    expect(second.structuredContent.data).toMatchObject({
      exhaustive: true,
      truncated: false,
    });
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("cursor minted for one pattern is rejected for a different pattern", async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), "ast-text-search-cursor-pattern-"),
  );
  const api = harness(root);
  try {
    await writeFile(
      path.join(root, "a.ts"),
      "const a = 30_000;\nconst b = 30_000;\nconst c = 30_000;\nNEEDLE\n",
    );
    const first = await api.call("text_search", {
      paths: ["a.ts"],
      pattern: "30_000",
      maxMatchesTotal: 2,
    });
    expect(first.isError, JSON.stringify(first)).not.toBeTrue();
    const cursor = first.structuredContent.data.cursor;
    expect(cursor?.length).toBeGreaterThan(0);

    const reused = await api.call("text_search", {
      paths: ["a.ts"],
      pattern: "NEEDLE",
      maxMatchesTotal: 2,
      cursor,
    });
    expect(reused.isError, JSON.stringify(reused)).toBeTrue();
    expect(reused.structuredContent.error?.code).toBe("invalid_scan_cursor");
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("inserting an earlier candidate between pages resumes at the cursor file", async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), "ast-text-search-cursor-insert-"),
  );
  const api = harness(root);
  try {
    await writeFile(path.join(root, "m.ts"), "hit m1\nhit m2\nhit m3\n");
    await writeFile(path.join(root, "n.ts"), "hit n1\n");
    const first = await api.call("text_search", {
      pattern: "hit",
      maxMatchesTotal: 2,
    });
    expect(first.isError, JSON.stringify(first)).not.toBeTrue();
    expect(first.structuredContent.data.items).toEqual([
      { path: "m.ts", line: 1, column: 1, text: "hit m1" },
      { path: "m.ts", line: 2, column: 1, text: "hit m2" },
    ]);
    const cursor = first.structuredContent.data.cursor;
    expect(cursor?.length).toBeGreaterThan(0);

    await writeFile(path.join(root, "a.ts"), "hit a0\n");
    const second = await api.call("text_search", {
      pattern: "hit",
      maxMatchesTotal: 100,
      cursor,
    });
    expect(second.isError, JSON.stringify(second)).not.toBeTrue();
    expect(second.structuredContent.data.items).toEqual([
      { path: "m.ts", line: 3, column: 1, text: "hit m3" },
      { path: "n.ts", line: 1, column: 1, text: "hit n1" },
    ]);
    expect(second.structuredContent.data).toMatchObject({
      exhaustive: true,
      truncated: false,
    });
    expect(second.structuredContent.data.scan).not.toHaveProperty(
      "continuation",
    );
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("catastrophic nested-quantifier regex is rejected at compile", async () => {
  const root = await mkdtemp(
    path.join(tmpdir(), "ast-text-search-nested-quantifier-"),
  );
  const api = harness(root);
  try {
    await writeFile(path.join(root, "a.ts"), "aaaaaaaaaa\n");
    const result = await api.call("text_search", {
      paths: ["a.ts"],
      pattern: "(a+)+$",
      regex: true,
    });
    expect(result.isError, JSON.stringify(result)).toBeTrue();
    expect(result.structuredContent.error?.code).toBe("invalid_pattern");
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("paged Unicode and zero-width matches preserve BOM, CRLF and final-line semantics", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-text-search-unicode-"));
  const api = harness(root);
  try {
    const raw = "😀x\r\nİx\nx";
    await writeFile(path.join(root, "mixed.txt"), "\uFEFF" + raw);
    const pattern = "(?=x)|$";
    const expected = raw.split("\n").flatMap((line, index) => {
      const text = line.replace(/\r$/, "");
      return [...text.matchAll(new RegExp(pattern, "g"))].map((match) => ({
        line: index + 1,
        column: match.index + 1,
        path: "mixed.txt",
        text,
      }));
    });
    const collected: typeof expected = [];
    let cursor: string | undefined;
    for (let page = 0; page <= expected.length; page++) {
      const result = await api.call("text_search", {
        paths: ["mixed.txt"],
        pattern,
        regex: true,
        maxMatchesTotal: 1,
        cursor,
      });
      const data = result.structuredContent.data;
      collected.push(...data.items);
      if (!data.cursor) break;
      expect(data.cursor).not.toBe(cursor);
      cursor = data.cursor;
    }
    expect(collected).toEqual(expected);
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("late malformed bytes cannot evade the working source limit after page demand stops", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-text-search-encoding-"));
  const api = harness(root);
  try {
    const bytes = Buffer.alloc(2 * 1024 * 1024, 97);
    bytes.write("hit hit\n");
    bytes[bytes.length - 1] = 0xff;
    await writeFile(path.join(root, "invalid.txt"), bytes);
    const result = await api.call("text_search", {
      pattern: "hit",
      maxMatchesTotal: 1,
    });
    expect(result.structuredContent.data).toMatchObject({
      items: [],
      scan: { omitted: { sourceSize: 1 } },
    });
    expect(result.structuredContent.data.cursor).toBeUndefined();
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
});
