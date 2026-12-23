import { parseReleaseSummary } from "./markdown.ts";
import { isChangeset } from "./path.ts";

export function validateEmptyChangeset(summary: string, id?: string) {
  if (summary.trim()) {
    const label = id ? `Empty changeset ${id}` : "Empty changeset";
    throw new Error(label + " must not contain a summary or details");
  }
}

export function validateChangeset(source: string) {
  const match = /^---\n([\s\S]*?)^---[ \t]*$([\s\S]*)/mu.exec(
    source.replaceAll("\r\n", "\n"),
  );
  if (!match || match.index !== 0)
    throw new Error("Expected Changesets frontmatter");

  const frontmatter = match[1]!.trim();
  const summary = match[2]!.trim();
  if (frontmatter === "" || frontmatter === "{}") {
    validateEmptyChangeset(summary);
    return;
  }
  if (
    !/^(?:"@mwillbanks\/ast-mcp"|'@mwillbanks\/ast-mcp'):[ \t]+(?:patch|minor|major)$/u.test(
      frontmatter,
    )
  )
    throw new Error(
      "Expected a patch, minor, or major bump for @mwillbanks/ast-mcp",
    );
  parseReleaseSummary(summary);
}

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd });
  if (result.exitCode !== 0)
    throw new Error(result.stderr.toString().trim() || "Git command failed");
  return result.stdout.toString();
}

export function checkReleaseIntent(cwd: string, base?: string, head = "HEAD") {
  const staged = base === undefined;
  const range = staged
    ? ["--cached"]
    : [git(cwd, "merge-base", base, head).trim(), head];
  const fields = git(
    cwd,
    "diff",
    "--raw",
    "-z",
    "--find-renames",
    ...range,
    "--",
  ).split("\0");
  let added = false;
  let netChangesets = 0;
  for (let index = 0; index < fields.length - 1; index++) {
    const [, mode, , , status] = fields[index]!.split(" ");
    const from = fields[++index]!;
    const renamed = status?.startsWith("R");
    const copied = status?.startsWith("C");
    const path = renamed || copied ? fields[++index]! : from;
    if ((renamed || status === "D") && isChangeset(from)) netChangesets--;
    if (status === "D" || !isChangeset(path)) continue;
    if (renamed || copied || status === "A") netChangesets++;
    try {
      if (mode !== "100644" && mode !== "100755")
        throw new Error("Expected a regular Markdown file");
      validateChangeset(git(cwd, "show", `${staged ? "" : head}:${path}`));
    } catch (cause) {
      throw new Error(`${path}: ${(cause as Error).message}`, { cause });
    }
    added ||= status === "A";
  }
  // Git can represent a heavily rewritten rename as a deletion and an addition.
  if (!staged && (!added || netChangesets <= 0))
    throw new Error(
      "Add a new changeset with bun run changeset or bun run changeset --empty.",
    );
}

export function runIntent(
  cwd: string,
  [mode, base, head]: string[],
  report = console.error,
) {
  try {
    if (mode === "--staged") checkReleaseIntent(cwd);
    else if (mode === "--range" && base) checkReleaseIntent(cwd, base, head);
    else throw new Error("Use --staged or --range BASE [HEAD]");
    return 0;
  } catch (error) {
    report((error as Error).message);
    return 1;
  }
}

if (import.meta.main)
  process.exitCode = runIntent(process.cwd(), process.argv.slice(2));
