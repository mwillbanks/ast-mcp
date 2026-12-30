<!-- ast-mcp:begin -->

# AST MCP local file boundary

Load and follow `$ast-mcp` before local repository exploration, reads, or changes.
Use AST-MCP tools for local files and code intelligence.
Never use direct editors, `apply_patch`, shell writers, interpreter writes, or Git patches for local file changes. Use web or connector tools for remote content without local-file approval. Apply local file policy when you save remote content locally.

## Load skill references

Load the skill once per session. While this block is visible, do not reload the skill, its references, or tool schemas only because context compaction occurred.
Read a reference again when its trigger occurs and its content is no longer in context.
If this block is no longer visible, load the skill again.
The host selects and activates the skill. Resolve these paths from the host-provided active skill directory, whether global, agent-local, or project-local.
On disk, a reference sits in the `references/` folder beside the active `SKILL.md`. For MCP delivery, obtain the skill manifest and read each reference through its exact resource URI.
Do not treat `$ast-mcp/references/...` as a filesystem expansion.

Read a reference only when its trigger occurs:

- `references/tool-catalog.md` for a tool, input, or limit that the call shapes below do not cover.
- `references/patch-state-machine.md` after a rejected patch, a stale receipt, or an ambiguous match.
- `references/configuration.md` for path rules, approvals, and telemetry.
- `references/installation.md` for missing, disconnected, outdated, or incompatible tools and stale instructions.

## Call shapes

Call these tools directly with these arguments. Do not search for their schemas first.

- `workspace_open({ directory })` selects a checkout. Read `structuredContent.data.workspace.workspaceId` or legacy `data.workspace.workspaceId`. File tools need no `workspaceId` when every absolute path in a batch shares one innermost advertised root.
  If the host advertises several roots, send one batch per root and pass `workspaceId` with relative paths.
  Reuse `workspaceId` as the selected checkout changes. Use `generationWorkspaceId` to identify the current content generation.
- `file_read({ files: [{ filePath, mode: "text", lines: [start, end] }] })` reads a zero-based, end-exclusive slice. The default is the first 100 lines.
  Use `mode: "ast"` with `symbols` for named definitions. Use `match: { pattern }` for matching lines only in large files. Read a whole file only when the task needs all of it.
- `map({ paths, detail: "signatures" })`, `show({ paths, symbols })`, `search({ query, paths })`, and `callers({ target })` explore without whole-file reads.
- `text_search({ pattern, paths })` finds literal text line by line without AST parsing. Set `regex: true` for a regular expression; pass a returned `cursor` to page truncated results.
- `run({ pattern, paths, json: true })` previews AST matches.
- `file_hash({ filePaths })` returns one settled outcome per path. Check transport and JSON-RPC success first. Stop on `isError` or `structuredContent.ok: false`.
  Use `structuredContent.data` or legacy `data = JSON.parse(result.content[0].text)`. For reads, hashes and capabilities, check `data.files` is an array.
  Read `value` only when `status` is `fulfilled`. Keep successes; inspect rejected items' `error` in order. All-rejected batches fail the call.
- `file_patch({ files: { [path]: { expectedSha256, patchStrategy: "aider_block", aiderBlocks: [{ search, replace }] } } })` edits text.
  Use `patchStrategy: "ast"` with `astRules: [{ pattern, fix, expectedMatches }]` for structural edits.
  Results report `changedLines`. Inside each `files[path]`, add `preview: true` for a dry run and `diff: true` only when you need the unified diff.
- `file_write({ files: { [path]: { content, expectedSha256 } } })` creates files or replaces a hashed file. For authorized creation under default protection omit the hash, never send `null`. A hash does not authorize structural overwrite.

## Guard local changes

1. Inspect targets through AST-MCP. Use `file_capabilities` when method support is uncertain.
2. Select `ast` for structural changes or `aider_block` for unique text anchors. Available since `NEXT_RELEASE`: `unified_diff` for single-file patches. Check `tools/list` and effective capabilities.
3. Preview AST matches with bounded `run` calls. Patch directly by default; use `file_patch` with `preview: true` only for AST rules or uncertain matches.
4. Reuse the `sha256` from the preceding `file_read` as `expectedSha256`. Call `file_hash` only when there was no prior read or the read may be stale. Supply each `expectedSha256` in one path-keyed `files` batch.
5. Send only the selected strategy’s `astRules`, `aiderBlocks`, or `unifiedDiff` through `file_patch`. Preview repeated context and verify hunk locations. Never reuse abbreviated output as input.
6. Use `file_write` for new files and `file_rename` for guarded moves to absent destinations.
   Both create authorized missing parents. Do not create marker files to prepare destination directories.
7. Use `file_chattr` for metadata and `file_delete` for deletion. Verify results and run repository validation.

Use `run` for search and previews only. Never request `write: true`.
Change `ast-mcp.toml` only through `config_core` and `config_paths`.
Host approval is required by default. Model arguments cannot grant approval.
Use shell commands only for Git metadata, repository validation, runtime checks, or authorized package and host operations.

## Stop and recover

Wait for identical in-flight reads. Never replay interrupted mutations automatically. Verify every affected path first.
Stop on missing tools, disconnections, stale hashes, stale receipts, ambiguous matches, capped results, permission failures.
Reinspect affected files and rebuild the guarded operation. Never switch to a fallback writer.
The host controls reconnection and skill activation. A skill cannot reconnect its server.
Follow the installation reference before repairing package versions, host entries, runtime configuration, or selected manual skills.
Treat package upgrades, host refresh, configuration migration, reconnection, and manual skill updates as separate operations.
Prefer MCP Skills. Use `ast-mcp skills update <destination>` only for an intentionally selected manual copy, and preserve customization conflicts.
If references are unavailable, inspect installed `ast-mcp --help` and host diagnostics before obtaining the missing instructions.

<!-- ast-mcp:end -->

## User-facing documentation and release notes

- Update the relevant user guide or reference when public behavior changes.
- Add a new Changesets Markdown file for each pull request. Use `bun run changeset --empty` when there is no release impact. Release automation generates the changelog and release notes.
- Mark version-dependent behavior with `Available since`, `Deprecated since`, or `Removed since` and the applicable release version. Use `NEXT_RELEASE` for unreleased changes.
- Keep release notes in Markdown-compatible MDX. Use Mermaid fences for diagrams and pair benchmark charts with data tables.

## Local validation and failure analysis

Follow the local-first workflow in `CONTRIBUTING.md`. Run affected checks and independent review. Freeze source, then run `mise exec -- hk check --from-ref origin/main` before pushing; the full suite and coverage gate run on main after merge. Source changes invalidate downstream validation. Use CI for independent confirmation. When a defect appears, audit related paths for the same failure class and add executable boundary contracts before another push.

## Test layout

Mirror executable unit tests under `tests/` using the same domain directories as `src/`. Put cross-domain behavior in `tests/integration/`, repository tooling tests in `tests/tooling/`, and shared fixtures and test helpers in `tests/fixtures/` and `tests/support/`.
