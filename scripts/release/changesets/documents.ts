import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { getReleasePlan } from "@changesets/get-release-plan";

import {
  renderReleaseNotes,
  validateReleaseVersion,
} from "../render-release-notes.ts";
import { type FormatterEnvironment, runChangesetsVersion } from "./config.ts";
import { validateEmptyChangeset } from "./intent.ts";
import { parseReleaseSummary, portableMarkdown } from "./markdown.ts";
import {
  hasReleasePlaceholder,
  nextRelease,
  stampReleasePlaceholder,
} from "./placeholder.ts";
import { readReleasePlan } from "./plan.ts";

const releases = "website/content/docs/releases/";
const preview = releases + nextRelease + ".mdx";

async function pending(root: string) {
  const { changesets } = await getReleasePlan(root);
  const notes = changesets
    .filter(({ id, releases, summary }) => {
      if (releases.length) return true;
      validateEmptyChangeset(summary, id);
      return false;
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((change) => parseReleaseSummary(change.summary));
  if (new Set(notes.map((note) => note.summary)).size !== notes.length)
    throw new Error("Duplicate release summary");
  return notes;
}

function page(
  version: string,
  overview: string,
  notes: Awaited<ReturnType<typeof pending>>,
) {
  const details = notes.map((note) => note.details).filter(Boolean);
  const body = [overview, ...details].join("\n\n");
  portableMarkdown(body);
  return stampReleasePlaceholder(
    `---\ntitle: ${version}\ndescription: Changes in AST-MCP ${version}.\n---\n\n${body}\n`,
    version,
  );
}

export async function buildPreview(root: string) {
  const path = join(root, preview);
  const notes = await pending(root);
  if (!notes.length) return rm(path, { force: true });
  await writeFile(
    path,
    page(
      nextRelease,
      notes.map((note) => "- " + note.summary).join("\n"),
      notes,
    ),
  );
}

async function stampGuides(root: string, version: string) {
  const stamped: string[] = [];
  for (const pattern of [
    "README.md",
    "docs/**/*.{md,mdx,json,yaml,yml,toml}",
    "website/content/docs/**/*.{md,mdx,json,yaml,yml,toml}",
  ]) {
    for await (const path of new Bun.Glob(pattern).scan({
      cwd: root,
      onlyFiles: true,
    })) {
      const absolute = join(root, path);
      const content = await readFile(absolute, "utf8");
      if (!hasReleasePlaceholder(content)) continue;
      if (path.replaceAll("\\", "/").startsWith(releases))
        throw new Error("Placeholder in historical release page");
      const updated = stampReleasePlaceholder(content, version);
      await writeFile(absolute, updated);
      if (/\.mdx?$/u.test(path)) stamped.push(path);
    }
  }
  return stamped;
}

// Run in the disposable candidate checkout, never the contributor's checkout.
export async function prepareVersion(
  root: string,
  formatter?: FormatterEnvironment,
) {
  const { nextVersion: version } = await readReleasePlan(root);
  if (!version) return null;
  const notes = await pending(root);
  const target = join(
    root,
    releases + validateReleaseVersion(version) + ".mdx",
  );
  if (await Bun.file(target).exists())
    throw new Error("Release page already exists");
  const changelog = join(root, "CHANGELOG.md");
  const history = await readFile(changelog, "utf8");
  if (
    !history.startsWith("# Changelog\n") ||
    hasReleasePlaceholder(history) ||
    history.split("\n").includes("## " + version)
  )
    throw new Error("Invalid changelog history");
  await runChangesetsVersion(root, undefined, formatter);
  const generated = await readFile(changelog, "utf8");
  const heading = "## " + version + "\n";
  const start = generated.indexOf(heading);
  const end = generated.indexOf("\n## ", start + heading.length);
  if (
    start < 0 ||
    (await Bun.file(join(root, "package.json")).json()).version !== version
  )
    throw new Error("Changesets version mismatch");
  const overview = generated
    .slice(start + heading.length, end === -1 ? undefined : end)
    .trim()
    // Changesets preserves filesystem order. Sort complete entries only within
    // each bump group so independent checkouts produce the same Git tree.
    .split("\n### ")
    .map((group) => {
      const [title, ...entries] = group.split(/\n+- /u);
      return [title, ...entries.map((entry) => entry.trimEnd()).sort()].join(
        "\n\n- ",
      );
    })
    .join("\n\n### ");
  const content = page(version, overview, notes);
  renderReleaseNotes(content, version);
  const entry = stampReleasePlaceholder(heading + "\n" + overview, version);
  await writeFile(
    changelog,
    history.replace(/^# Changelog\n/u, () => "# Changelog\n\n" + entry + "\n"),
  );
  await rm(join(root, preview), { force: true });
  const guides = await stampGuides(root, version);
  await writeFile(target, content, { flag: "wx" });
  await Bun.$`${process.execPath} fmt ${target} ${guides}`.cwd(root).quiet();
  return version;
}

if (import.meta.main) await buildPreview(join(import.meta.dir, "../../.."));
