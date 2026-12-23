import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  checkReleaseIntent,
  runIntent,
  validateChangeset,
} from "../../scripts/release/changesets/intent.ts";

const empty = "---\n---\n";
const patch = '---\n"@mwillbanks/ast-mcp": patch\n---\nFix a regression.\n';

test("validates empty intent and portable release summaries", () => {
  expect(() => validateChangeset(empty)).not.toThrow();
  expect(() => validateChangeset(patch.replaceAll("\n", "\r\n"))).not.toThrow();
  expect(() =>
    validateChangeset(patch + "\n## Details\n\nAdditional context.\n"),
  ).not.toThrow();
  for (const invalid of [
    "Fix a regression.",
    empty + "Substantive summary.\n",
    patch.replace("patch", "build"),
    patch.replace("@mwillbanks/ast-mcp", "other"),
    patch.replace("Fix a regression.", ""),
    patch + "\nAnother paragraph without a Details heading.\n",
    patch.replace("Fix a regression.", "Inject <Component />."),
  ])
    expect(() => validateChangeset(invalid)).toThrow();
});

test("requires new intent against the merge base, but only validates staged structure", () => {
  const root = mkdtempSync(join(tmpdir(), "changeset-intent-"));
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  try {
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: root, env });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return result.stdout.toString();
    };
    const write = (name: string, source: string) =>
      writeFileSync(join(root, ".changeset", name), source);
    git("init", "-b", "main");
    git("config", "user.name", "Changeset Test");
    git("config", "user.email", "test@example.invalid");
    git("config", "core.hooksPath", "/dev/null");
    mkdirSync(join(root, ".changeset"));
    write("existing.md", patch);
    git("add", ".");
    git("commit", "-m", "base");
    git("switch", "-c", "topic");
    const errors: string[] = [];
    const report = (message: string) => {
      errors.push(message);
    };
    expect(runIntent(root, ["--range"], report)).toBe(1);
    expect(errors[0]).toContain("Use --staged");
    expect(runIntent(root, ["--range", "missing"], report)).toBe(1);
    expect(runIntent(root, ["--staged"])).toBe(0);
    expect(() => checkReleaseIntent(root, "main")).toThrow(
      "Add a new changeset",
    );

    write("config.json", "{}");
    write("README.md", "Guide");
    mkdirSync(join(root, ".changeset", "pre"));
    write("pre/ReadMe.md", "Guide");
    write("pre/AGENTS.md", "Agent guidance");
    write("pre/CLAUDE.md", "Agent guidance");
    write("pre/GEMINI.md", "Agent guidance");
    write("existing.md", patch.replace("Fix", "Resolve"));
    git("add", ".");
    expect(() => checkReleaseIntent(root)).not.toThrow();
    git("commit", "-m", "change existing intent and guidance");
    expect(() => checkReleaseIntent(root, "main")).toThrow(
      "Add a new changeset",
    );

    write("existing.md", patch);
    renameSync(
      join(root, ".changeset/existing.md"),
      join(root, ".changeset/renamed.md"),
    );
    git("add", "-A");
    git("commit", "-m", "rename intent");
    expect(() => checkReleaseIntent(root, "main")).toThrow(
      "Add a new changeset",
    );

    git("rm", ".changeset/renamed.md");
    git("commit", "-m", "delete intent");
    expect(() => checkReleaseIntent(root, "main")).toThrow(
      "Add a new changeset",
    );

    write("replacement.md", empty);
    git("add", ".");
    git("commit", "-m", "rewrite and rename intent");
    const status = git("diff", "--name-status", "-M", "main", "HEAD");
    expect(status).toContain("D\t.changeset/existing.md");
    expect(status).toContain("A\t.changeset/replacement.md");
    expect(() => checkReleaseIntent(root, "main")).toThrow(
      "Add a new changeset",
    );

    write("new.md", empty + "Substantive summary.\n");
    git("add", ".");
    expect(() => checkReleaseIntent(root)).toThrow("must not contain");
    git("commit", "-m", "add invalid empty intent");
    expect(() => checkReleaseIntent(root, "main")).toThrow("must not contain");
    write("new.md", "invalid");
    git("add", ".");
    write("new.md", empty);
    expect(() => checkReleaseIntent(root)).toThrow(".changeset/new.md:");
    git("add", ".");
    expect(() => checkReleaseIntent(root)).not.toThrow();
    git("commit", "-m", "add explicit empty intent");
    expect(runIntent(root, ["--range", "main", "HEAD"])).toBe(0);
    write("new.md", "invalid");
    expect(() => checkReleaseIntent(root, "main")).not.toThrow();
    write("new.md", empty);

    for (const file of ["agents.md", "Claude.md", "gemini.md", "pre/next.md"]) {
      write(file, empty + "Substantive summary.\n");
      git("add", ".");
      const error = `.changeset/${file}: Empty changeset must not contain`;
      expect(() => checkReleaseIntent(root)).toThrow(error);
      git("commit", "-m", "add invalid changeset alongside valid intent");
      expect(() => checkReleaseIntent(root, "main")).toThrow(error);
      write(file, empty);
      git("add", ".");
      expect(() => checkReleaseIntent(root)).not.toThrow();
      git("commit", "-m", "correct changeset");
      expect(() => checkReleaseIntent(root, "main")).not.toThrow();
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
