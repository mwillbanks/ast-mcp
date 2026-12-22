import { expect, test } from "bun:test";

import { assertArchiveVersion } from "../../scripts/build/pack-npm.ts";
import {
  standaloneCompileOptions,
  standaloneLancePackage,
} from "../../scripts/build/standalone.ts";

test("archives accept stable releases and canonical source-bound canaries only", () => {
  const sha = "0123456789abcdef".repeat(2) + "01234567";
  for (const version of ["1.20.0", `0.0.0-canary-g${sha}`])
    expect(() => assertArchiveVersion(version)).not.toThrow();
  for (const version of [
    "latest",
    "1.2.3-beta",
    "01.2.3",
    "0.0.0-canary-g123",
    `0.0.0-canary-g${sha}0`,
    `1.2.3-canary-g${sha}`,
    `0.0.0-canary-g${sha.toUpperCase()}`,
  ])
    expect(() => assertArchiveVersion(version)).toThrow();
});

test("standalone compilation uses trimmed AOT without ambient configuration", () => {
  const host = standaloneCompileOptions("output");
  expect(host).not.toHaveProperty("target");
  expect(host).toMatchObject({
    aot: true,
    autoloadBunfig: false,
    autoloadDotenv: false,
    aotAllowCodeFromDisk: true,
    trim: {
      allow: expect.arrayContaining(["cli", "run", "install", "ffi"]),
    },
  });
  expect(standaloneCompileOptions("output", "bun-linux-x64").outfile).toMatch(
    /[/\\]ast-mcp$/u,
  );
  const windows = standaloneCompileOptions("output", "bun-windows-x64");
  expect(windows.outfile).toMatch(/[/\\]ast-mcp\.exe$/u);
  expect(windows.trim).toMatchObject({
    allow: expect.arrayContaining(["jit", "interpreter"]),
  });
  expect(windows.target).toBe("bun-windows-x64");
});

test("native npm dependencies preserve platform ABI selection", () => {
  expect(standaloneLancePackage("linux-arm64")).toBe(
    "@lancedb/lancedb-linux-arm64-gnu",
  );
  expect(standaloneLancePackage("linux-arm64-musl")).toBe(
    "@lancedb/lancedb-linux-arm64-musl",
  );
  expect(standaloneLancePackage("windows-x64")).toBe(
    "@lancedb/lancedb-win32-x64-msvc",
  );
  expect(() => standaloneLancePackage("unsupported")).toThrow();
});
