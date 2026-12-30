import { describe, expect, test } from "bun:test";

import { parseSource } from "../../src/intelligence/parser/index.ts";
import {
  acquireWorker,
  ParseFactsCache,
  parseCacheKey,
  releaseWorker,
} from "../../src/tools/code-intelligence-cache.ts";
import { computeNative } from "../../src/tools/code-intelligence-compute.ts";
import { parseWithinBudget } from "../../src/tools/code-intelligence-worker.ts";
import {
  decodeScanCursor,
  displayPath,
  displayResultPaths,
  encodeScanCursor,
} from "../../src/tools/code-intelligence.ts";

const source = [
  'const title = "λ";',
  "export function target() { return title; }",
  "export function entry() { return target(); }",
].join("\n");
const file = {
  facts: parseSource({ languageId: "typescript", source }),
  path: "/workspace/entry.ts",
  source,
};

class TestWorker extends EventTarget {
  references = 0;
  stops = 0;

  ref() {
    this.references++;
  }

  unref() {
    this.references--;
  }

  terminate() {
    this.stops++;
  }

  worker() {
    return this as unknown as Worker;
  }
}

describe("displayPath in code intelligence", () => {
  test("checkout root wins over a narrower request root", () => {
    expect(displayPath("/repo/src", "/repo/src/a.ts", "/repo")).toBe(
      "src/a.ts",
    );
    expect(displayPath("/repo/src", "/repo/src/a.ts")).toBe("a.ts");
  });

  test("a shared path prefix is not containment", () => {
    expect(displayPath("/repo", "/repo2/a.ts", "/repo")).toBe("/repo2/a.ts");
  });

  test("tolerates trailing slashes on roots", () => {
    expect(displayPath("/tmp/srv/", "/repo/src/a.ts", "/repo/")).toBe(
      "src/a.ts",
    );
  });

  test("rewrites result path fields and cycle paths only", () => {
    const replacements = new Map([
      ["../entry.ts", "entry.ts"],
      ["../lib.ts", "lib.ts"],
    ]);
    const payload = {
      cycles: ["../entry.ts -> ../lib.ts -> ../entry.ts"],
      items: [
        { path: "../entry.ts", target: "../entry.ts" },
        { from: "../entry.ts", to: "../lib.ts" },
        { from: "../lib.ts", to: "external-package" },
      ],
    };
    expect(displayResultPaths(payload, replacements)).toEqual({
      cycles: ["entry.ts -> lib.ts -> entry.ts"],
      items: [
        { path: "entry.ts", target: "../entry.ts" },
        { from: "entry.ts", to: "lib.ts" },
        { from: "lib.ts", to: "external-package" },
      ],
    });
    expect(displayResultPaths(payload, new Map())).toBe(payload);
  });

  test("returns the original subtree when no path changes", () => {
    const replacements = new Map([["../entry.ts", "entry.ts"]]);
    const unchanged = {
      items: [{ path: "other.ts", name: "x" }],
      cycles: ["a.ts -> b.ts"],
    };
    expect(displayResultPaths(unchanged, replacements)).toBe(unchanged);
    const mixed = {
      changed: { path: "../entry.ts" },
      unchanged: unchanged.items,
    };
    const rewritten = displayResultPaths(mixed, replacements) as typeof mixed;
    expect(rewritten).not.toBe(mixed);
    expect(rewritten.changed).toEqual({ path: "entry.ts" });
    expect(rewritten.unchanged).toBe(unchanged.items);
  });
});

describe("scan continuation cursor", () => {
  test("round-trips an opaque fingerprint and next path", () => {
    const cursor = encodeScanCursor("0123456789abcdef", "src/next.ts");
    expect(decodeScanCursor(cursor)).toEqual({
      v: 2,
      fp: "0123456789abcdef",
      nextPath: "src/next.ts",
    });
    expect(cursor).not.toContain("src/next.ts");
  });

  test("rejects malformed, legacy-offset and out-of-shape cursors", () => {
    const legacy = Buffer.from(JSON.stringify({ offset: 42 })).toString(
      "base64url",
    );
    for (const cursor of ["", "not-a-cursor", "eyJvZmZzZXQiOi0xfQ", legacy]) {
      expect(() => decodeScanCursor(cursor)).toThrow(
        expect.objectContaining({ code: "invalid_scan_cursor" }),
      );
    }
  });
});

describe("native parse worker budget", () => {
  test("slices symbols and calls to fit instead of failing the reply", () => {
    const heavy = Array.from(
      { length: 500 },
      (_, index) =>
        `export function marker${index}() { return dependency(); }\n`,
    ).join("");
    const original = parseSource({ languageId: "typescript", source: heavy });
    expect(original.partial).toBeFalse();
    // Budget above the untouched remainder (exports etc.) but below the
    // trimmed symbols+calls payload, so only slicing can make it fit.
    const remainderBytes = Buffer.byteLength(
      JSON.stringify({
        ...original,
        nodes: [],
        references: [],
        symbols: [],
        calls: [],
      }),
    );
    const maxReplyBytes = remainderBytes + 100_000;
    expect(
      Buffer.byteLength(
        JSON.stringify({ ...original, nodes: [], references: [] }),
      ),
    ).toBeGreaterThan(maxReplyBytes);
    const { bytes, value } = parseWithinBudget({
      kind: "parse",
      languageId: "typescript",
      source: heavy,
      maxReplyBytes,
      partialOnBudget: true,
    });
    expect(bytes).toBeLessThanOrEqual(maxReplyBytes);
    expect(bytes).toBe(Buffer.byteLength(JSON.stringify(value)));
    expect(value.partial).toBeTrue();
    expect(value.nodes).toEqual([]);
    expect(value.references).toEqual([]);
    expect(value.symbols.length).toBeLessThan(original.symbols.length);
    expect(value.symbols.length).toBeGreaterThan(0);
    expect(value.calls.length).toBeLessThan(original.calls.length);
    expect(value.symbols).toEqual(
      original.symbols.slice(0, value.symbols.length),
    );
    // Terminal case: even empty symbols/calls cannot fit a tiny budget, so
    // the caller still sees bytes > max and raises the budget error.
    const exhausted = parseWithinBudget({
      kind: "parse",
      languageId: "typescript",
      source: heavy,
      maxReplyBytes: 10,
      partialOnBudget: true,
    });
    expect(exhausted.bytes).toBeGreaterThan(10);
    expect(exhausted.value.symbols).toEqual([]);
    expect(exhausted.value.calls).toEqual([]);
  });
});

describe("native parse worker retention", () => {
  test("reuses only compatible workers and discards workers that fail while idle", () => {
    const failed = new TestWorker();
    const retained = new TestWorker();
    const replacement = new TestWorker();
    releaseWorker(failed.worker(), "failed-grammar");
    releaseWorker(retained.worker(), "retained-grammar");
    try {
      expect(failed.references).toBe(-1);
      failed.dispatchEvent(new Event("error"));
      expect(failed.stops).toBe(1);
      expect(acquireWorker(() => replacement.worker(), "failed-grammar")).toBe(
        replacement.worker(),
      );
      expect(
        acquireWorker(() => replacement.worker(), "retained-grammar"),
      ).toBe(retained.worker());
      expect(retained.references).toBe(0);
      retained.dispatchEvent(new Event("error"));
      expect(retained.stops).toBe(0);
    } finally {
      acquireWorker(() => replacement.worker(), "retained-grammar");
      retained.terminate();
      replacement.terminate();
    }
  });

  test("a failed idle worker occupies its slot until termination settles", async () => {
    const exited = Promise.withResolvers<void>();
    const failed = new TestWorker();
    failed.terminate = () => exited.promise;
    const overflow = new TestWorker();
    releaseWorker(failed.worker(), "idle");
    for (let i = 0; i < 3; i++)
      releaseWorker(new TestWorker().worker(), "idle");
    try {
      failed.dispatchEvent(new Event("error"));
      const retiring = releaseWorker(overflow.worker(), "idle");
      expect(overflow.stops).toBe(1);
      exited.resolve();
      await exited.promise;
      await retiring;
      const replacement = new TestWorker();
      releaseWorker(replacement.worker(), "idle");
      expect(replacement.stops).toBe(0);
    } finally {
      exited.resolve();
      for (let i = 0; i < 4; i++)
        acquireWorker(() => new TestWorker().worker(), "idle").terminate();
    }
  });

  test("grammar eviction keeps the returning request charged until exit", async () => {
    const exited = Promise.withResolvers<void>();
    const stale = new TestWorker();
    stale.terminate = () => exited.promise;
    releaseWorker(stale.worker(), "stale");
    for (let i = 0; i < 3; i++)
      releaseWorker(new TestWorker().worker(), "current");
    try {
      const pending = releaseWorker(new TestWorker().worker(), "current");
      expect(pending).toBeInstanceOf(Promise);
      expect(await Promise.race([pending, "retiring"])).toBe("retiring");
      exited.reject(new Error("exit failed"));
      await pending;
    } finally {
      exited.resolve();
      for (let i = 0; i < 4; i++)
        acquireWorker(() => new TestWorker().worker(), "current").terminate();
    }
  });

  test("bounds idle workers and evicts incompatible grammars first", () => {
    const reusable = Array.from({ length: 4 }, () => new TestWorker());
    const overflow = new TestWorker();
    const newGrammar = new TestWorker();
    for (const item of reusable) releaseWorker(item.worker(), "old-grammar");
    try {
      releaseWorker(overflow.worker(), "old-grammar");
      expect(overflow.stops).toBe(1);
      releaseWorker(newGrammar.worker(), "new-grammar");
      expect(reusable[0]?.stops).toBe(1);
      reusable[0]?.dispatchEvent(new Event("error"));
      expect(reusable[0]?.stops).toBe(1);
      expect(acquireWorker(() => overflow.worker(), "new-grammar")).toBe(
        newGrammar.worker(),
      );
    } finally {
      for (const item of reusable) {
        acquireWorker(() => overflow.worker(), "old-grammar");
        item.terminate();
      }
      acquireWorker(() => overflow.worker(), "new-grammar");
      newGrammar.terminate();
    }
  });
});

describe("bounded native intelligence", () => {
  test("preserves direct-tool definitions and callers in a batched read", async () => {
    const [batch, definition, callers] = await Promise.all([
      computeNative(
        "read_symbols",
        { symbols: ["target", "missing"] },
        [file],
        "/workspace",
        [],
      ),
      computeNative("show", { target: "target" }, [file], "/workspace", []),
      computeNative("callers", { target: "target" }, [file], "/workspace", []),
    ]);
    if (
      !("items" in batch) ||
      !("items" in definition) ||
      !("items" in callers)
    )
      throw new Error("Expected definition and call results");
    expect(batch.items).toEqual([
      {
        symbol: "target",
        status: "found",
        definition: { items: definition.items, total: 1, truncated: false },
        callers: { items: callers.items, total: 1, truncated: false },
      },
      {
        symbol: "missing",
        status: "missing",
        definition: { items: [], total: 0, truncated: false },
        callers: { items: [], total: 0, truncated: false },
      },
    ]);
  });

  test("preserves ordered compact outcomes at the exact UTF-8 budget", async () => {
    const symbols = ["target", "λ", "target"];
    const expected = {
      items: symbols.map((symbol) => ({ symbol, status: "truncated" })),
      schema: "ast-mcp.read_symbols.v1",
      total: symbols.length,
      truncated: true,
    };
    const budget = Buffer.byteLength(JSON.stringify(expected));
    const read = (budget: number) =>
      computeNative(
        "read_symbols",
        { symbols, budget },
        [file],
        "/workspace",
        [],
      );
    expect(await read(budget)).toEqual(expected);
    await expect(read(budget - 1)).rejects.toMatchObject({
      code: "intelligence_budget_exceeded",
      retryable: true,
    });
  });

  test("keeps details that fit beside compact outcomes", async () => {
    const expected = {
      items: [
        {
          symbol: "missing",
          status: "missing",
          definition: { items: [], total: 0, truncated: false },
          callers: { items: [], total: 0, truncated: false },
        },
        { symbol: "target", status: "truncated" },
      ],
      schema: "ast-mcp.read_symbols.v1",
      total: 2,
      truncated: true,
    };
    const budget = Buffer.byteLength(JSON.stringify(expected));
    const batch = await computeNative(
      "read_symbols",
      { symbols: ["missing", "target"], budget },
      [file],
      "/workspace",
      [],
    );
    expect(batch).toEqual(expected);
  });

  test("distinguishes an incomplete scan from a definitive miss", async () => {
    const input = { symbols: ["target", "missing"] };
    const fromOmittedFiles = await computeNative(
      "read_symbols",
      input,
      [file],
      "/workspace",
      [],
      undefined,
      false,
    );
    const fromPartialFacts = await computeNative(
      "read_symbols",
      input,
      [{ ...file, facts: { ...file.facts, partial: true } }],
      "/workspace",
      [],
    );
    expect(fromOmittedFiles).toMatchObject({
      truncated: true,
      items: [
        { symbol: "target", status: "incomplete", definition: { total: 1 } },
        { symbol: "missing", status: "incomplete", definition: { total: 0 } },
      ],
    });
    expect(fromPartialFacts).toEqual(fromOmittedFiles);
  });

  test("keys cached facts by source, language and workspace scope", () => {
    const cache = new ParseFactsCache();
    const key = parseCacheKey("worktree:a", "typescript", source);
    cache.set(key, file.facts, 1);
    expect(cache.get(key)?.payload.toString()).toBe(JSON.stringify(file.facts));
    expect(
      cache.get(parseCacheKey("worktree:b", "typescript", source)),
    ).toBeUndefined();
    expect(
      cache.get(parseCacheKey("worktree:a", "javascript", source)),
    ).toBeUndefined();
    expect(
      cache.get(parseCacheKey("worktree:a", "typescript", source + "\n")),
    ).toBeUndefined();
  });

  test("evicts least-recently used backing buffers at the byte limit", () => {
    const bytes = Buffer.byteLength(JSON.stringify(file.facts));
    const cache = new ParseFactsCache(bytes * 2, 3);
    cache.set("keep", file.facts, 1);
    cache.set("evict", file.facts, 1);
    expect(cache.get("keep")?.payload.buffer.byteLength).toBe(bytes);
    cache.set("new", file.facts, 7);
    expect(cache.get("evict")).toBeUndefined();
    expect(cache.get("keep")?.transferredBytes).toBe(1);
    expect(cache.get("new")?.transferredBytes).toBe(7);
  });

  test("enforces the entry limit independently of payload size", () => {
    const cache = new ParseFactsCache(Number.MAX_SAFE_INTEGER, 1);
    cache.set("old", file.facts, 1);
    cache.set("new", file.facts, 2);
    expect(cache.get("old")).toBeUndefined();
    expect(cache.get("new")?.transferredBytes).toBe(2);
  });
});
