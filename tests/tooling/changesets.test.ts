import { afterEach, expect, test } from "bun:test";
import {
  mkdtemp,
  rm,
  mkdir,
  writeFile,
  readFile,
  readdir,
  copyFile,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertArchiveVersion } from "../../scripts/build/pack-npm.ts";
import { runChangesetsVersion } from "../../scripts/release/changesets/config.ts";
import { readReleasePlan } from "../../scripts/release/changesets/plan.ts";
import { createCanarySnapshot } from "../../scripts/release/changesets/snapshot.ts";

const sha = "abc12345".repeat(5);
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function fixture(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "changesets-"));
  roots.push(root);
  const directory = join(root, ".changeset");
  await mkdir(directory);
  await copyFile(
    join(import.meta.dir, "../../.changeset/config.json"),
    join(directory, "config.json"),
  );
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "@mwillbanks/ast-mcp", version: "1.2.3" }),
  );
  for (const [id, content] of Object.entries(files))
    await writeFile(join(directory, id + ".md"), content);
  return root;
}
const bump = (type: string) =>
  `---\n"@mwillbanks/ast-mcp": ${type}\n---\nImprove handling of #42.\n`;
const empty = "---\n---\n";
for (const { files, nextVersion, changesetIds, emptyChangesetIds } of [
  { files: {}, nextVersion: null, changesetIds: [], emptyChangesetIds: [] },
  {
    files: { noop: empty },
    nextVersion: null,
    changesetIds: [],
    emptyChangesetIds: ["noop"],
  },
  {
    files: { small: bump("patch"), feature: bump("minor"), noop: empty },
    nextVersion: "1.3.0",
    changesetIds: ["feature", "small"],
    emptyChangesetIds: ["noop"],
  },
  {
    files: { breaking: bump("major") },
    nextVersion: "2.0.0",
    changesetIds: ["breaking"],
    emptyChangesetIds: [],
  },
] satisfies Array<{
  files: Record<string, string>;
  nextVersion: string | null;
  changesetIds: string[];
  emptyChangesetIds: string[];
}>) {
  test(`plan and isolated snapshot: ${Object.keys(files).join(",") || "no changesets"}`, async () => {
    const root = await fixture(files);
    const plan = {
      currentVersion: "1.2.3",
      nextVersion,
      changesetIds,
      emptyChangesetIds,
    };
    expect(await readReleasePlan(root)).toEqual(plan);
    const version = await createCanarySnapshot(root, sha);
    assertArchiveVersion(version);
    expect(version).toBe("0.0.0-canary-g" + sha);
    expect(await readReleasePlan(root)).toEqual(plan);
    expect((await readdir(root)).sort()).toEqual([
      ".changeset",
      "package.json",
    ]);
  });
}
test("invalid intent never becomes a fallback patch", async () => {
  for (const content of [
    "oops",
    bump("other"),
    bump("none"),
    bump("patch").replace("@mwillbanks/ast-mcp", "other"),
    bump("patch").split("Improve")[0],
  ]) {
    const root = await fixture({ bad: content });
    await expect(createCanarySnapshot(root, sha)).rejects.toThrow();
  }
  const wrongPackage = await fixture({});
  await writeFile(join(wrongPackage, "package.json"), "{}");
  await expect(readReleasePlan(wrongPackage)).rejects.toThrow("single stable");
  await expect(
    createCanarySnapshot(await fixture({}), "abc"),
  ).rejects.toThrow();
});
test("Bun runs stable Changesets version with the repository TypeScript formatter", async () => {
  const root = await fixture({ small: bump("patch"), noop: empty });
  await symlink(
    join(import.meta.dir, "../../scripts"),
    join(root, "scripts"),
    "junction",
  );
  await runChangesetsVersion(root);
  expect(await readReleasePlan(root)).toEqual({
    currentVersion: "1.2.4",
    nextVersion: null,
    changesetIds: [],
    emptyChangesetIds: [],
  });
  expect(await readFile(join(root, "CHANGELOG.md"), "utf8")).toContain(
    "https://github.com/mwillbanks/ast-mcp/issues/42",
  );
});
