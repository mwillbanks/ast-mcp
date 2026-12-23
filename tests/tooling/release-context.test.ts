import { expect, test } from "bun:test";

import {
  releaseContext,
  parseReleaseContext,
} from "../../scripts/release/context.ts";

const sourceSha = "a".repeat(40);
const sourceTree = "b".repeat(40);
const version = "0.0.0-canary-g" + sourceSha;

test("release context binds each distribution tag and version to immutable source", () => {
  for (const [channel, candidate, distributionTag] of [
    ["canary", version, "canary"],
    ["stable", "0.10.0", "latest"],
  ] as const) {
    const expected = {
      channel,
      sourceSha,
      sourceTree,
      version: candidate,
      distributionTag,
    };
    expect(
      releaseContext(channel, sourceSha, sourceTree, candidate),
    ).toMatchObject(expected);
    expect(parseReleaseContext(JSON.stringify(expected))).toMatchObject(
      expected,
    );
    for (const patch of [
      { channel: "preview" },
      { sourceTree: "HEAD" },
      { sourceSha: "main" },
      { version: "v1" },
      { distributionTag: "other" },
    ]) {
      expect(() =>
        parseReleaseContext(JSON.stringify({ ...expected, ...patch })),
      ).toThrow();
    }
  }
  expect(() =>
    releaseContext("canary", sourceTree, sourceSha, version),
  ).toThrow();
  expect(() =>
    releaseContext("stable", sourceSha, sourceTree, version),
  ).toThrow();
  expect(() =>
    releaseContext("canary", sourceSha, sourceTree, "1.2.3"),
  ).toThrow();
});
