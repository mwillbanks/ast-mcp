import { expect, test } from "bun:test";

import {
  canarySnapshotTag,
  canaryVersion,
  parseCanaryVersion,
  releaseBotId,
  releaseBranch,
  releaseBranchRef,
} from "../../scripts/release/identity.ts";

const sha = "abcdef0123".repeat(4);

test("Changesets and canary versions share the full lowercase source identity", () => {
  expect(canarySnapshotTag(sha)).toBe("canary-g" + sha);
  expect(canaryVersion(sha)).toBe("0.0.0-canary-g" + sha);
  expect(parseCanaryVersion(canaryVersion(sha))).toBe(sha);
});

test("rejects malformed or noncanonical canary identities", () => {
  for (const invalid of [
    sha.toUpperCase(),
    sha.slice(1),
    sha + "0",
    sha + "\n",
    "g".repeat(40),
  ]) {
    expect(() => canaryVersion(invalid)).toThrow();
    expect(parseCanaryVersion("0.0.0-canary-g" + invalid)).toBeUndefined();
  }

  for (const invalid of [
    null,
    0,
    "1.2.3",
    "1.2.3-canary-g" + sha,
    canaryVersion(sha) + "+local",
    "v" + canaryVersion(sha),
  ])
    expect(parseCanaryVersion(invalid)).toBeUndefined();
});

test("CI dispatch authorization agrees with the release branch and bot policy", async () => {
  const ci = await Bun.file(
    new URL("../../.github/workflows/ci.yml", import.meta.url),
  ).text();
  expect(ci.match(/const botId = (\d+);/u)?.[1]).toBe(String(releaseBotId));
  expect(ci.match(/const branch = "([^"]+)";/u)?.[1]).toBe(releaseBranch);

  const guards = [
    ["Verify trusted Changesets release dispatch", "=="],
    ["Regenerate and authenticate the current release candidate", "=="],
    ["Check PR release intent", "!="],
  ] as const;
  const lines = ci.split("\n");
  for (const [step, operator] of guards) {
    const stepLine = lines.findIndex(
      (line) => line.trim() === "- name: " + step,
    );
    expect(stepLine, step).toBeGreaterThanOrEqual(0);
    const guard = lines[stepLine + 1]?.trim();
    expect(guard, step).toStartWith("if: ");
    expect(
      guard?.match(/github\.ref\s*([!=]=)\s*'([^']+)'/u)?.slice(1),
      step,
    ).toEqual([operator, releaseBranchRef]);
  }
});
