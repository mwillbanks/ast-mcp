export function isChangeset(path: string) {
  // Match the directories and filename exclusions used by @changesets/read.
  const match = /^\.changeset\/(?:pre\/)?([^./][^/]*)$/u.exec(path);
  const name = match?.[1];
  return (
    name !== undefined &&
    name.endsWith(".md") &&
    name.toLowerCase() !== "readme.md" &&
    !["AGENTS.md", "CLAUDE.md", "GEMINI.md"].includes(name)
  );
}
