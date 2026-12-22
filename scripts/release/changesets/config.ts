export const rootPackage = "@mwillbanks/ast-mcp";

export type FormatterEnvironment =
  | { AST_MCP_CAPTURE: string }
  | { AST_MCP_ATTRIBUTION: string };

export async function runChangesetsVersion(
  cwd: string,
  snapshotTag?: string,
  formatter?: FormatterEnvironment,
) {
  const cli = Bun.resolveSync("@changesets/cli/bin.js", import.meta.dir);
  const args = snapshotTag ? ["--snapshot", snapshotTag] : [];
  await Bun.$`${process.execPath} ${cli} version ${args}`
    .cwd(cwd)
    .env({
      ...process.env,
      AST_MCP_CAPTURE: undefined,
      AST_MCP_ATTRIBUTION: undefined,
      ...formatter,
    })
    .quiet();
}
