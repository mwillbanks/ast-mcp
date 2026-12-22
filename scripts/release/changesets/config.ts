export const rootPackage = "@mwillbanks/ast-mcp";

export async function runChangesetsVersion(cwd: string, snapshotTag?: string) {
  const cli = Bun.resolveSync("@changesets/cli/bin.js", import.meta.dir);
  const args = snapshotTag ? ["--snapshot", snapshotTag] : [];
  await Bun.$`${process.execPath} ${cli} version ${args}`.cwd(cwd).quiet();
}
