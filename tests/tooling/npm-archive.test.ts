import { expect, test } from "bun:test";

import { assertArchiveVersion } from "../../scripts/build/pack-npm.ts";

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
