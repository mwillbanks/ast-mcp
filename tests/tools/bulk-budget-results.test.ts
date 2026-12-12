import { expect, test } from "bun:test";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { McpServer, ServerContext } from "@modelcontextprotocol/server";

import { withConfig } from "../../src/config";
import { parseSource } from "../../src/intelligence/parser/index.ts";
import registerCodeIntelligence from "../../src/tools/code-intelligence";
import { hermeticConfig } from "../support/hermetic-config";

test("member and cycle output limits report incomplete results after exhaustive scans", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-bulk-output-budget-"));
  const api = harness(root);
  try {
    await writeFile(
      path.join(root, "first.ts"),
      'import { second } from "./second"; export const first = 1; export const extra = 2;',
    );
    await writeFile(
      path.join(root, "second.ts"),
      'import { first } from "./first"; export const second = 1;',
    );
    for (const name of ["map", "digest"]) {
      const result = await api.call(name, { max_members: 0 });
      expect(result.isError).not.toBeTrue();
      expect(result.structuredContent.data).toMatchObject({
        exhaustive: false,
        truncated: true,
        scan: { exhaustive: true, truncated: false, parsed: 2 },
      });
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({
        exhaustive: false,
        truncated: true,
      });
    }
    const completeCycles = await api.call("cycles");
    expect(completeCycles.isError).not.toBeTrue();
    expect(completeCycles.structuredContent.data).toMatchObject({
      exhaustive: true,
      truncated: false,
    });
    expect(JSON.stringify(completeCycles.structuredContent.data)).toContain(
      "first.ts",
    );
    const limitedCycles = await api.call("cycles", { budget: 2 });
    expect(limitedCycles.isError).not.toBeTrue();
    expect(limitedCycles.structuredContent.data).toMatchObject({
      exhaustive: false,
      truncated: true,
      scan: { exhaustive: true, truncated: false, parsed: 2 },
    });
    expect(JSON.parse(limitedCycles.content[0]!.text)).toMatchObject({
      cycles: [],
      exhaustive: false,
      truncated: true,
    });
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

const sourceLimit = 2 * 1024 * 1024;
const requestLimit = 16 * 1024 * 1024;
type Reply = {
  isError?: boolean;
  content: Array<{ text: string }>;
  structuredContent: {
    data: {
      cursor?: string;
      exhaustive: boolean;
      truncated: boolean;
      total?: number;
      suggestedNextCall?: string;
      items?: Array<{ path?: string; name?: string }>;
      files?: unknown[];
      scan: {
        candidates: number;
        parsed: number;
        exhaustive: boolean;
        truncated: boolean;
        omitted: Record<string, number> | 0;
        paths: Record<string, string[]>;
        pathsTruncated: boolean;
        continuation?: { cursor: string; remaining: number };
      };
    };
    error?: { code: string };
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
  registerCodeIntelligence(
    server as unknown as McpServer,
    async (_args, operation) => withConfig(hermeticConfig(root), operation),
  );
  return {
    close: () => server.close(),
    call: (name: string, input: Record<string, unknown> = {}) =>
      handlers.get(name)!(
        { root, timeout_ms: 30_000, ...input },
        {} as ServerContext,
      ),
  };
}

function assertIncomplete(reply: Reply) {
  expect(reply.isError, JSON.stringify(reply)).not.toBeTrue();
  expect(reply.structuredContent.data).toMatchObject({
    exhaustive: false,
    truncated: true,
    scan: { exhaustive: false, truncated: true },
  });
  // Agents read the compact text projection as well as structuredContent.
  expect(JSON.parse(reply.content[0]!.text)).toMatchObject({
    exhaustive: false,
    truncated: true,
    scan: { exhaustive: false, truncated: true },
  });
}

test("bulk source-size omissions continue scanning and bound diagnostic paths across native tools", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-bulk-source-size-"));
  const api = harness(root);
  try {
    const omitted = Array.from(
      { length: 25 },
      (_, index) => `a${String(index).padStart(2, "0")}.ts`,
    );
    for (const name of omitted) {
      const file = path.join(root, name);
      await writeFile(file, "");
      await truncate(file, sourceLimit + 1);
    }
    await writeFile(
      path.join(root, "valid.ts"),
      'import { other } from "./z-other"; export function marker() { return other(); }',
    );
    await writeFile(
      path.join(root, "z-other.ts"),
      "export function other() { return 1; }",
    );
    for (const [name, input] of [
      ["map", {}],
      ["digest", {}],
      ["search", { query: "marker" }],
      ["graph", {}],
      ["deps", { file: "valid.ts" }],
      ["reverse_deps", { file: "z-other.ts" }],
      ["cycles", {}],
    ] as const) {
      const result = await api.call(name, input);
      assertIncomplete(result);
      const scan = result.structuredContent.data.scan;
      expect(scan).toMatchObject({
        candidates: 27,
        parsed: 2,
        omitted: { sourceSize: 25, sourceBytes: 0, parsedFacts: 0 },
        pathsTruncated: true,
      });
      expect(scan.paths.sourceSize).toEqual(omitted.slice(0, 20));
      if (name === "search")
        expect(result.structuredContent.data.items).toHaveLength(1);
      if (name === "graph" || name === "deps" || name === "reverse_deps")
        expect(result.structuredContent.data.items).toHaveLength(1);
    }
    for (const selection of [{ file: omitted[0] }, { paths: [omitted[0]] }]) {
      const exact = await api.call("map", selection);
      expect(exact.isError, JSON.stringify(exact)).not.toBeTrue();
      expect(exact.structuredContent.data).toMatchObject({
        exhaustive: false,
        truncated: true,
        total: 0,
        scan: { exhaustive: false, omitted: { sourceSize: 1 } },
      });
      expect(
        exact.structuredContent.data.suggestedNextCall?.length,
      ).toBeGreaterThan(0);
    }
    const recovered = await api.call("search", {
      file: "valid.ts",
      query: "marker",
    });
    expect(recovered.isError).not.toBeTrue();
    expect(recovered.structuredContent.data).toMatchObject({
      exhaustive: true,
      truncated: false,
    });
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("aggregate source exhaustion returns retained results and reports every unscanned candidate", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-bulk-source-bytes-"));
  const api = harness(root);
  try {
    const source = "export const marker = 1;".padEnd(sourceLimit, " ");
    const names = Array.from({ length: 9 }, (_, index) => `file-${index}.ts`);
    for (const name of names) await writeFile(path.join(root, name), source);
    await writeFile(path.join(root, "z-tail.ts"), "export const tail = 1;");
    const result = await api.call("digest");
    assertIncomplete(result);
    expect(result.structuredContent.data.files).toHaveLength(8);
    expect(result.structuredContent.data.scan).toMatchObject({
      candidates: 10,
      parsed: 8,
      omitted: { sourceSize: 0, sourceBytes: 2, parsedFacts: 0 },
      paths: { sourceBytes: ["file-8.ts", "z-tail.ts"] },
    });
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("aggregate parsed-facts exhaustion preserves graph results and does not charge computation twice", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-bulk-parsed-facts-"));
  const api = harness(root);
  try {
    const source =
      'import { dependency } from "external-package";\n' +
      Array.from(
        { length: 300 },
        (_, index) =>
          `export function marker${index}() { return dependency(); }\n`,
      ).join("");
    const facts = parseSource({
      languageId: "typescript",
      source,
      maxNodes: 100_000,
    });
    expect(facts.partial).toBeFalse();
    const factBytes = Buffer.byteLength(JSON.stringify(facts));
    const retained = Math.floor(requestLimit / factBytes);
    expect(retained).toBeGreaterThan(0);
    expect(retained).toBeLessThan(49);
    const names = Array.from(
      { length: retained + 2 },
      (_, index) => `file-${String(index).padStart(2, "0")}.ts`,
    );
    expect(Buffer.byteLength(source) * names.length).toBeLessThan(requestLimit);
    for (const name of names) await writeFile(path.join(root, name), source);
    const result = await api.call("graph", { limit: 100, budget: 100_000 });
    assertIncomplete(result);
    expect(result.structuredContent.data.items).toHaveLength(retained);
    expect(result.structuredContent.data.scan).toMatchObject({
      candidates: names.length,
      parsed: retained,
      omitted: { sourceSize: 0, sourceBytes: 0, parsedFacts: 2 },
      paths: { parsedFacts: names.slice(retained) },
    });
    // Graph results are transitive over the whole scan, so a tail-window
    // cursor would not continue this computation: no continuation emitted.
    expect(result.structuredContent.data.scan.continuation).toBeUndefined();
    expect(result.structuredContent.data.suggestedNextCall).toContain(
      "narrower",
    );
    expect(result.structuredContent.data.suggestedNextCall).not.toContain(
      "cursor",
    );
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("single-file pattern search over a >128KB fixture returns items instead of a budget error", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-bulk-single-file-"));
  const api = harness(root);
  try {
    const source =
      'import { dependency } from "external-package";\n' +
      Array.from(
        { length: 3_000 },
        (_, index) =>
          `export function marker${index}() { return dependency(); }\n`,
      ).join("");
    expect(Buffer.byteLength(source)).toBeGreaterThan(128 * 1024);
    await writeFile(path.join(root, "big.ts"), source);
    const run = await api.call("run", {
      file: "big.ts",
      pattern: "dependency()",
    });
    expect(run.isError, JSON.stringify(run)).not.toBeTrue();
    expect(run.structuredContent.data).toMatchObject({
      total: 3_000,
      truncated: true,
    });
    expect(run.structuredContent.data.items).toHaveLength(200);
    const found = await api.call("search", {
      file: "big.ts",
      query: "marker2999",
    });
    expect(found.isError, JSON.stringify(found)).not.toBeTrue();
    expect(found.structuredContent.data.items).toEqual([
      expect.objectContaining({ name: "marker2999", path: "big.ts" }),
    ]);
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("broad search stopped by the aggregate budget offers a continuation for the remaining candidates", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-bulk-continuation-"));
  const api = harness(root);
  try {
    const source =
      'import { dependency } from "external-package";\n' +
      Array.from(
        { length: 300 },
        (_, index) =>
          `export function marker${index}() { return dependency(); }\n`,
      ).join("");
    const facts = parseSource({
      languageId: "typescript",
      source,
      maxNodes: 100_000,
    });
    const factBytes = Buffer.byteLength(JSON.stringify(facts));
    const retained = Math.floor(requestLimit / factBytes);
    expect(retained).toBeGreaterThan(0);
    const names = Array.from(
      { length: retained + 2 },
      (_, index) => `file-${String(index).padStart(2, "0")}.ts`,
    );
    for (const name of names) await writeFile(path.join(root, name), source);
    const first = await api.call("search", {
      query: "dependency",
      limit: 10_000,
    });
    expect(first.isError, JSON.stringify(first)).not.toBeTrue();
    const firstData = first.structuredContent.data;
    expect(firstData).toMatchObject({
      exhaustive: false,
      truncated: true,
      scan: { exhaustive: false, parsed: retained },
    });
    const omittedTotal = Object.values(firstData.scan.omitted).reduce(
      (sum, count) => sum + count,
      0,
    );
    expect(omittedTotal).toBeGreaterThan(0);
    expect(firstData.scan.continuation).toMatchObject({ remaining: 2 });
    expect(firstData.scan.continuation?.cursor.length).toBeGreaterThan(0);
    expect(firstData.suggestedNextCall?.length).toBeGreaterThan(0);
    expect(firstData.suggestedNextCall).toContain(
      firstData.scan.continuation?.cursor,
    );
    // Page 2 is driven only through the top-level cursor.
    expect(firstData.cursor).toBe(firstData.scan.continuation?.cursor);
    const second = await api.call("search", {
      query: "dependency",
      limit: 10_000,
      cursor: firstData.cursor,
    });
    expect(second.isError, JSON.stringify(second)).not.toBeTrue();
    const secondData = second.structuredContent.data;
    expect(secondData.scan).toMatchObject({
      candidates: names.length,
      parsed: 2,
      exhaustive: true,
    });
    expect(secondData.cursor).toBeUndefined();
    expect(secondData.scan.continuation).toBeUndefined();
    const remainingPaths = [
      ...new Set((secondData.items ?? []).map((item) => item.path)),
    ].sort();
    expect(remainingPaths).toEqual(names.slice(retained));
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("broad search whose first file alone exceeds the reply budget offers no continuation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-bulk-no-progress-"));
  const api = harness(root);
  try {
    const source =
      'import { dependency } from "external-package";\n' +
      Array.from(
        { length: 3_000 },
        (_, index) =>
          `export function marker${index}() { return dependency(); }\n`,
      ).join("");
    const facts = parseSource({
      languageId: "typescript",
      source,
      maxNodes: 100_000,
    });
    // A lone file whose facts alone bust the per-reply cap: in a broad
    // (non-exact) scan no trimming applies, so retrying from offset 0
    // would deterministically fail the same way.
    expect(Buffer.byteLength(JSON.stringify(facts))).toBeGreaterThan(
      requestLimit,
    );
    await writeFile(path.join(root, "big.ts"), source);
    await writeFile(
      path.join(root, "z-small.ts"),
      'import { dependency } from "external-package";\nexport function smallMarker() { return dependency(); }\n',
    );
    const result = await api.call("search", {
      query: "dependency",
      limit: 10_000,
    });
    expect(result.isError, JSON.stringify(result)).not.toBeTrue();
    expect(result.structuredContent.data).toMatchObject({
      exhaustive: false,
      truncated: true,
      total: 0,
      scan: {
        exhaustive: false,
        parsed: 0,
        omitted: { parsedFacts: 2 },
      },
    });
    expect(result.structuredContent.data.scan.continuation).toBeUndefined();
    expect(result.structuredContent.data.suggestedNextCall).toContain(
      "narrower",
    );
    expect(result.structuredContent.data.suggestedNextCall).not.toContain(
      "cursor",
    );
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("scan_limit continuation is gated to unionable tools", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-bulk-scan-limit-"));
  const api = harness(root);
  try {
    for (const name of ["markerA", "markerB", "markerC"])
      await writeFile(
        path.join(root, `${name.slice(-1).toLowerCase()}.ts`),
        `export const ${name} = 1;\n`,
      );
    const searched = await api.call("search", {
      query: "marker",
      scan_limit: 2,
    });
    expect(searched.isError, JSON.stringify(searched)).not.toBeTrue();
    expect(searched.structuredContent.data.scan).toMatchObject({
      parsed: 2,
      omitted: { scanLimit: 1 },
      continuation: { remaining: 1 },
    });
    // Page 2 is driven only through the top-level cursor.
    expect(searched.structuredContent.data.cursor).toBe(
      searched.structuredContent.data.scan.continuation?.cursor,
    );
    expect(JSON.parse(searched.content[0]!.text).cursor).toBe(
      searched.structuredContent.data.cursor,
    );
    const resumed = await api.call("search", {
      query: "marker",
      scan_limit: 2,
      cursor: searched.structuredContent.data.cursor,
    });
    expect(resumed.isError, JSON.stringify(resumed)).not.toBeTrue();
    expect(resumed.structuredContent.data.scan).toMatchObject({
      candidates: 3,
      parsed: 1,
      exhaustive: true,
    });
    expect(resumed.structuredContent.data.cursor).toBeUndefined();
    expect(resumed.structuredContent.data.scan.continuation).toBeUndefined();
    const pagedPaths = [
      ...(searched.structuredContent.data.items ?? []).map((item) => item.path),
      ...(resumed.structuredContent.data.items ?? []).map((item) => item.path),
    ];
    expect(new Set(pagedPaths).size).toBe(pagedPaths.length);
    expect([...pagedPaths].sort()).toEqual(["a.ts", "b.ts", "c.ts"]);
    const graphed = await api.call("graph", { scan_limit: 2 });
    expect(graphed.isError, JSON.stringify(graphed)).not.toBeTrue();
    expect(graphed.structuredContent.data).toMatchObject({
      exhaustive: false,
      truncated: true,
      scan: { parsed: 2, omitted: { scanLimit: 1 } },
    });
    expect(graphed.structuredContent.data.scan.continuation).toBeUndefined();
    expect(graphed.structuredContent.data.cursor).toBeUndefined();
    expect(graphed.structuredContent.data.suggestedNextCall).toContain(
      "narrower",
    );
    expect(graphed.structuredContent.data.suggestedNextCall).not.toContain(
      "cursor",
    );
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("live search reflects dirty-tree edits made after an earlier scan", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-bulk-dirty-tree-"));
  const api = harness(root);
  try {
    const file = path.join(root, "live.ts");
    await writeFile(file, "export function alphaMarker() { return 1; }");
    const before = await api.call("search", { query: "alphaMarker" });
    expect(before.isError, JSON.stringify(before)).not.toBeTrue();
    expect(before.structuredContent.data).toMatchObject({
      total: 1,
      exhaustive: true,
    });
    await writeFile(file, "export function betaMarker() { return 2; }");
    const after = await api.call("search", { query: "betaMarker" });
    expect(after.isError, JSON.stringify(after)).not.toBeTrue();
    expect(after.structuredContent.data).toMatchObject({
      total: 1,
      exhaustive: true,
      items: [expect.objectContaining({ name: "betaMarker" })],
    });
    const stale = await api.call("search", { query: "alphaMarker" });
    expect(stale.structuredContent.data).toMatchObject({
      total: 0,
      exhaustive: true,
    });
    expect(stale.structuredContent.data.suggestedNextCall).toBeUndefined();
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("cursor is honoured only for continuation tools", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-bulk-cursor-gate-"));
  const api = harness(root);
  try {
    for (const name of ["markerA", "markerB", "markerC"])
      await writeFile(
        path.join(root, `${name.slice(-1).toLowerCase()}.ts`),
        `export const ${name} = 1;\n`,
      );
    const searched = await api.call("search", {
      query: "marker",
      scan_limit: 2,
    });
    expect(searched.isError, JSON.stringify(searched)).not.toBeTrue();
    const validCursor =
      searched.structuredContent.data.scan.continuation?.cursor;
    expect(validCursor?.length).toBeGreaterThan(0);

    // A valid cursor still pages a continuation (unionable) tool.
    const resumed = await api.call("search", {
      query: "marker",
      scan_limit: 2,
      cursor: validCursor,
    });
    expect(resumed.isError, JSON.stringify(resumed)).not.toBeTrue();
    expect(resumed.structuredContent.data.scan).toMatchObject({
      candidates: 3,
      parsed: 1,
      exhaustive: true,
    });
    expect(resumed.structuredContent.data.scan.continuation).toBeUndefined();

    // A malformed cursor on a continuation tool gets the typed envelope.
    const malformed = await api.call("search", {
      query: "marker",
      cursor: "not-a-cursor",
    });
    expect(malformed.isError, JSON.stringify(malformed)).toBeTrue();
    expect(malformed.structuredContent.error?.code).toBe("invalid_scan_cursor");

    // The same valid cursor on a transitive tool is rejected, not windowed.
    const graphed = await api.call("graph", { cursor: validCursor });
    expect(graphed.isError, JSON.stringify(graphed)).toBeTrue();
    expect(graphed.structuredContent.error?.code).toBe("invalid_scan_cursor");

    // read_symbols is not a continuation tool: per-symbol paging would let a
    // later page overwrite a found definition with "missing".
    const readSymbols = await api.call("read_symbols", {
      symbols: ["markerA"],
      cursor: validCursor,
    });
    expect(readSymbols.isError, JSON.stringify(readSymbols)).toBeTrue();
    expect(readSymbols.structuredContent.error?.code).toBe(
      "invalid_scan_cursor",
    );
    const readSymbolsPage = await api.call("read_symbols", {
      symbols: ["markerA"],
      scan_limit: 1,
    });
    expect(
      readSymbolsPage.isError,
      JSON.stringify(readSymbolsPage),
    ).not.toBeTrue();
    expect(
      readSymbolsPage.structuredContent.data.scan.continuation,
    ).toBeUndefined();
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("scan cursor is bound to the scan that minted it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-bulk-cursor-fp-"));
  const api = harness(root);
  try {
    for (const name of ["markerA", "markerB", "markerC"])
      await writeFile(
        path.join(root, `${name.slice(-1).toLowerCase()}.ts`),
        `export const ${name} = 1;\n`,
      );
    const searched = await api.call("search", {
      query: "marker",
      scan_limit: 1,
    });
    expect(searched.isError, JSON.stringify(searched)).not.toBeTrue();
    const cursor = searched.structuredContent.data.scan.continuation?.cursor;
    expect(cursor?.length).toBeGreaterThan(0);
    // Same eligible inventory and next file, but a changed scan parameter:
    // the fingerprint must reject before any window is sliced.
    for (const changed of [
      { paths: ["a.ts", "b.ts", "c.ts"] },
      { lang: "typescript" },
      { query: "markerB" },
    ]) {
      const resumed = await api.call("search", {
        query: "marker",
        scan_limit: 1,
        cursor,
        ...changed,
      });
      expect(resumed.isError, JSON.stringify(resumed)).toBeTrue();
      expect(resumed.structuredContent.error?.code).toBe("invalid_scan_cursor");
    }
    // Unchanged parameters still resume.
    const resumed = await api.call("search", {
      query: "marker",
      scan_limit: 1,
      cursor,
    });
    expect(resumed.isError, JSON.stringify(resumed)).not.toBeTrue();
    expect(resumed.structuredContent.data.scan).toMatchObject({
      candidates: 3,
      parsed: 1,
      continuation: { remaining: 1 },
    });
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("scan cursor resumes at its next file after an earlier file is inserted", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-bulk-cursor-insert-"));
  const api = harness(root);
  try {
    await writeFile(path.join(root, "m1.ts"), "export const markerOne = 1;\n");
    await writeFile(path.join(root, "m2.ts"), "export const markerTwo = 2;\n");
    await writeFile(
      path.join(root, "m3.ts"),
      "export const markerThree = 3;\n",
    );
    const first = await api.call("search", {
      query: "marker",
      scan_limit: 2,
    });
    expect(first.isError, JSON.stringify(first)).not.toBeTrue();
    expect(first.structuredContent.data.scan).toMatchObject({
      parsed: 2,
      continuation: { remaining: 1 },
    });
    expect(first.structuredContent.data.cursor).toBe(
      first.structuredContent.data.scan.continuation?.cursor,
    );
    const cursor = first.structuredContent.data.cursor;
    // Sorts before the cursor's next file (m3.ts) but after m1.ts.
    await writeFile(
      path.join(root, "m1b.ts"),
      "export const markerInserted = 4;\n",
    );
    const resumed = await api.call("search", {
      query: "marker",
      scan_limit: 2,
      cursor,
    });
    expect(resumed.isError, JSON.stringify(resumed)).not.toBeTrue();
    // Offset paging would repeat m2.ts here; path paging resumes at m3.ts.
    expect(resumed.structuredContent.data.scan).toMatchObject({
      candidates: 4,
      parsed: 1,
      exhaustive: true,
    });
    expect(resumed.structuredContent.data.scan.continuation).toBeUndefined();
    expect(
      (resumed.structuredContent.data.items ?? []).map((item) => item.path),
    ).toEqual(["m3.ts"]);
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("output-truncated page suppresses scan continuation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ast-bulk-output-cut-"));
  const api = harness(root);
  try {
    const hits = Array.from(
      { length: 250 },
      (_, index) => `export const hitMarker${index} = ${index};\n`,
    ).join("");
    await writeFile(path.join(root, "a.ts"), hits);
    await writeFile(
      path.join(root, "b.ts"),
      "export const hitMarkerTail = 1;\n",
    );
    const first = await api.call("search", {
      query: "hitMarker",
      scan_limit: 1,
    });
    expect(first.isError, JSON.stringify(first)).not.toBeTrue();
    expect(first.structuredContent.data).toMatchObject({
      total: 250,
      truncated: true,
      exhaustive: false,
      scan: { parsed: 1, omitted: { scanLimit: 1 } },
    });
    expect(first.structuredContent.data.items).toHaveLength(200);
    // 50 hits were cut inside page 1 by the default limit; a cursor to b.ts
    // must not be presented as completing those lost items.
    expect(first.structuredContent.data.scan.continuation).toBeUndefined();
    expect(first.structuredContent.data.cursor).toBeUndefined();
    expect(first.structuredContent.data.suggestedNextCall).toContain(
      "narrower",
    );
    expect(first.structuredContent.data.suggestedNextCall).not.toContain(
      "cursor",
    );
  } finally {
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
