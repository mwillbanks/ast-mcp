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
import {
  buildPreview,
  prepareVersion,
} from "../../scripts/release/changesets/documents.ts";
import { parseReleaseSummary } from "../../scripts/release/changesets/markdown.ts";
import { readReleasePlan } from "../../scripts/release/changesets/plan.ts";
import { createCanarySnapshot } from "../../scripts/release/changesets/snapshot.ts";
import {
  checkoutContext,
  parseReleaseContext,
} from "../../scripts/release/context.ts";
import { renderReleaseNotes } from "../../scripts/release/render-release-notes.ts";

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
    const sourceBytes = async () => {
      const paths = [
        "package.json",
        ...(await readdir(join(root, ".changeset")))
          .sort()
          .map((name) => join(".changeset", name)),
      ];
      return Promise.all(
        paths.map(async (path) => [path, await readFile(join(root, path))]),
      );
    };
    const original = await sourceBytes();
    const version = await createCanarySnapshot(root, sha);
    expect(await sourceBytes()).toEqual(original);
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

const rich =
  "# Feature\n\n| Example | Value |\n| --- | --- |\n| Value | 2 |\n\n~~~mermaid\nflowchart LR\nA --> B\n~~~";
test("parse only a root Details marker and preserve code and tables", () => {
  expect(parseReleaseSummary("One\nline.\n\n## Details\n\n" + rich)).toEqual({
    summary: "One line.",
    details: "#" + rich,
  });
  expect(parseReleaseSummary("Use `{code}`.")).toEqual({
    summary: "Use `{code}`.",
    details: "",
  });
  for (const input of [
    "# Change",
    "One\n\nTwo",
    "One\n\n> ## Details",
    "One\n\n## Details",
    "One\n\n## Details\n\n## Details\n\nMore",
    "Use {call()}.",
    "Use <Component />.",
    "One\n\n## Details\n\nexport const foo = 1",
  ])
    expect(() => parseReleaseSummary(input)).toThrow();
});
test("preview, stable page, attributed changelog and GitHub notes preserve distinct representations", async () => {
  const root = await fixture({
    small:
      bump("patch") +
      "\n## Details\n\n" +
      rich +
      "\n\nAvailable since NEXT_RELEASE.",
  });
  await symlink(
    join(import.meta.dir, "../../scripts"),
    join(root, "scripts"),
    "junction",
  );
  const releases = join(root, "website/content/docs/releases");
  await mkdir(releases, { recursive: true });
  const history = "# Changelog\n\n## 1.2.3\n\n- Historical note.\n";
  await writeFile(join(root, "CHANGELOG.md"), history);
  await writeFile(join(root, "README.md"), "Available since NEXT_RELEASE.");
  const preview = join(releases, "NEXT_RELEASE.mdx");
  await buildPreview(root);
  expect(await readFile(preview, "utf8")).toContain("#" + rich);
  expect(await prepareVersion(root)).toBe("1.2.4");
  expect(await Bun.file(preview).exists()).toBe(false);
  const page = await readFile(join(releases, "1.2.4.mdx"), "utf8");
  const log = await readFile(join(root, "CHANGELOG.md"), "utf8");
  expect(log).toContain("## 1.2.4");
  expect(log).not.toContain("flowchart");
  expect(log).toEndWith(history.slice(12));
  for (const output of [log, page, renderReleaseNotes(page, "1.2.4")])
    expect(output).toContain("https://github.com/mwillbanks/ast-mcp/issues/42");
  const github = renderReleaseNotes(page, "1.2.4");
  expect(github).toContain("## Feature");
  expect(github).toMatch(/\| Value +\| 2 +\|/u);
  expect(github).toContain("mermaid\nflowchart LR\nA --> B");
  expect(github).toContain("Available since 1.2.4.");
  expect(await readFile(join(root, "README.md"), "utf8")).toBe(
    "Available since 1.2.4.\n",
  );
  expect(await prepareVersion(root)).toBeNull();
});
test("reject duplicate summaries and never overwrite published pages", async () => {
  const duplicate = await fixture({ a: bump("patch"), b: bump("minor") });
  await expect(buildPreview(duplicate)).rejects.toThrow("Duplicate");
  const root = await fixture({ a: bump("patch") });
  const releases = join(root, "website/content/docs/releases");
  await mkdir(releases, { recursive: true });
  const existing = join(releases, "1.2.4.mdx");
  await writeFile(existing, "Released.");
  await expect(prepareVersion(root)).rejects.toThrow("already exists");
  expect(await readFile(existing, "utf8")).toBe("Released.");
});
test("a second changeset cannot close the first changeset's fence", async () => {
  for (const delimiter of ["~~~", "```"]) {
    const root = await fixture({
      a:
        bump("patch") +
        "\n## Details\n\n" +
        delimiter +
        "mermaid\nflowchart LR\nA --> B",
      b:
        bump("minor").replace("#42", "#43") +
        "\n## Details\n\nOther detail.\n\n" +
        delimiter,
    });
    await expect(buildPreview(root)).rejects.toThrow(
      "Unclosed release code fence",
    );
    await expect(prepareVersion(root)).rejects.toThrow(
      "Unclosed release code fence",
    );
    expect((await readReleasePlan(root)).changesetIds).toEqual(["a", "b"]);
    expect(() =>
      parseReleaseSummary("Summary.\n\n## Details\n\n" + delimiter),
    ).toThrow("Unclosed");
  }
});

test("binds both release channels to the selected Git checkout and only stamps isolated snapshots", async () => {
  const root = await fixture({ small: bump("patch") });
  await Bun.$`git init -b main`.cwd(root).quiet();
  await Bun.$`git add .`.cwd(root).quiet();
  await Bun.$`git -c core.hooksPath=/dev/null -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -m base`
    .cwd(root)
    .quiet();
  const manifest = Bun.file(join(root, "package.json"));
  const original = await manifest.text();
  for (const channel of ["stable", "canary"]) {
    const output = join(root, channel);
    await checkoutContext(root, "resolve", {
      RELEASE_CHANNEL: channel,
      GITHUB_OUTPUT: output,
    });
    const input = (await readFile(output, "utf8"))
      .trim()
      .slice("context=".length);
    const context = parseReleaseContext(input);
    expect(await manifest.text()).toBe(original);
    expect(context.sourceSha).toBe(
      (await Bun.$`git rev-parse HEAD`.cwd(root).quiet().text()).trim(),
    );
    await expect(
      checkoutContext(root, "apply", {
        RELEASE_CONTEXT: JSON.stringify({ ...context, sourceTree: sha }),
      }),
    ).rejects.toThrow("checkout mismatch");
    await checkoutContext(root, "apply", { RELEASE_CONTEXT: input });
    expect((await manifest.json()).version).toBe(
      channel === "stable" ? "1.2.3" : "0.0.0-canary-g" + context.sourceSha,
    );
    if (channel === "stable") {
      expect(await manifest.text()).toBe(original);
      await expect(
        checkoutContext(root, "apply", {
          RELEASE_CONTEXT: JSON.stringify({ ...context, version: "1.2.4" }),
        }),
      ).rejects.toThrow("version mismatch");
    }
  }
  await expect(checkoutContext(root, "skip", {})).rejects.toThrow(
    "Expected resolve or apply",
  );
});
