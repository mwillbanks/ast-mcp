import { dirname, join } from "node:path";

import { getReleasePlan } from "@changesets/get-release-plan";

import { validateEmptyChangeset } from "./intent.ts";

const cli = Bun.resolveSync("@changesets/cli/bin.js", import.meta.dir);
// Use the installed Changesets parser so aliases and option ordering match.
const { cac } = await import(Bun.resolveSync("cac", dirname(cli)));
const parser = cac("changeset");
parser.globalCommand.option("-h, --help", "Show help");
parser.globalCommand.option("--empty", "Add an empty changeset");
parser.globalCommand.option("-m, --message <text>", "Changeset summary");
const { options } = parser.parse(Bun.argv, { run: false });

function last(value: unknown): unknown {
  return Array.isArray(value) ? value.at(-1) : value;
}

const args = Bun.argv.slice(2);
const showVersion = args.length === 1 && ["-v", "--version"].includes(args[0]!);
if (!options.help && !showVersion) {
  if (last(options.empty))
    validateEmptyChangeset(String(last(options.message) ?? ""));
  const root = process.cwd();
  if (await Bun.file(join(root, ".changeset/config.json")).exists()) {
    const { changesets } = await getReleasePlan(root);
    for (const { id, releases, summary } of changesets)
      if (!releases.length) validateEmptyChangeset(summary, id);
  }
}

const child = Bun.spawn([process.execPath, cli, ...args], {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exitCode = await child.exited;
