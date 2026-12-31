---
name: ast-mcp
description: Use for local repository exploration, code intelligence, guarded file operations, AST-MCP installation, diagnostics, recovery, and unexpected-behavior reports. Use when tools disconnect, approvals fail, configuration needs migration, or selected manual skills need updates. Do not use for unrelated remote-only research, supplied text, or general AST explanations.
---

# AST MCP

Use AST-MCP for local files and local code intelligence.
Use web or connector tools for remote content without local-file approval.
Apply local file policy when you save remote content locally.
Never use direct editors, shell writers, or interpreter writes to bypass this boundary.

## Load the correct instructions

The host selects and activates the skill.
For disk delivery, resolve relative links from the active skill directory, whether global or project-local.
For MCP delivery, request each reference through its exact manifest URI.
Do not invent a `$ast-mcp/references/...` filesystem path.
Reading a resource does not activate a skill.
Load this skill once per session and each reference only when its trigger occurs.
The managed bootstrap block keeps the core call shapes in context. While it stays visible, do not reload this skill, its references, or tool schemas only because compaction occurred.
Read a reference again when its trigger occurs and its content is no longer in context.
If the block is no longer visible, load this skill again.

- Load [tool-catalog.md](references/tool-catalog.md) for tool inputs, workspace selection, indexing, retrieval, and graph operations.
- Load [cli.md](references/cli.md) for supported CLI commands, subcommands, options, and output.
- Load [diagnostics.md](references/diagnostics.md) for failures, approval probes, host policy conflicts, and release checks.
- Load [host-context.md](references/host-context.md) for host permission limits and exact checkout selection.
- Load [issue-reporting.md](references/issue-reporting.md) before drafting or submitting an unexpected-behavior report.
- Load [patch-state-machine.md](references/patch-state-machine.md) after a rejected patch, a stale receipt, or an ambiguous match.
- Load [installation.md](references/installation.md) for missing tools, disconnections, upgrades, stale instructions, or configuration migration.
- Load [configuration.md](references/configuration.md) for path rules, approvals, telemetry, and CLI output.

## Diagnose unexpected behavior

Use MCP `diagnostics` for the connected server or CLI `doctor` when MCP is unavailable.
Every diagnostic and issue workflow must attempt a fresh latest stable version check.
Report unavailable checks explicitly. Never infer the connected version from an installed executable.
Search open and closed upstream issues before proposing a new report.
Read likely matches and preserve reporting authorization boundaries.
Keep Codex-specific recovery separate from Claude, Claude Desktop, Grok, Copilot, and other MCP hosts.

## Linked worktrees and concurrent edits

Treat each linked checkout as its own workspace. Edits and HEAD changes in one checkout do not invalidate another checkout selection or its content generation. When one linked checkout contains another, exclude the inner checkout from the parent overlay, live source scans, and index builds. Resolve relative paths from the selected checkout and canonicalize absolute paths before checking checkout boundaries.

Bind index publications and evidence to their checkout and content generation. Use `generationWorkspaceId` to identify the generation behind returned evidence. Refresh before requesting current evidence. Preview receipts still require the original target hash and content generation.

## Check availability

1. Reuse live sessions. Confirm that file tools and direct intelligence tools are callable. A cached tool list does not prove readiness.
2. If tools are missing or disconnected, stop mutation and load the installation reference.
3. Let the host reconnect the server, then verify discovery and a bounded read.
4. Reinspect pending files after any connection failure. Never switch to another writer.

Never replay an interrupted mutation automatically. Independently check every affected path, including both rename endpoints and deletion targets.
If all paths match the candidate, stop. Only a verified original state permits a fresh guarded attempt. Confirm absence for creation.
Stop on mixed, inaccessible, or third-party state. Use separate stdio hosts when clients need independent process lifetimes.

## Explore local code

Wait for an identical pending read instead of sending a duplicate. Share it only within the same session, authorization scope, checkout, and workspace generation.

1. Start unfamiliar work with `digest`. Use `map` for file structure and `show` for symbols.
2. Use `search` or `find_related` for discovery, and `context` for nearby calls.
3. Use `impact` before shared API changes. Use callers, dependencies, and graph tools to check affected code.
4. Batch independent reads when schemas permit. Use `read_symbols` for several exact definitions and callers in one bounded request. Keep overlapping writes and dependent operations sequential.
5. Keep native intelligence requests within one project root. Use absolute paths for linked worktrees.
6. Use `file_read` with explicit `mode` when intent matters.
7. Use source `symbols`, structured-document `selectors`, or bounded `lines` ranges. Text mode defaults to the first 100 lines.
   Read a whole file only when the task needs all of it. Prefer `map` over AST mode without `symbols`, which returns the full source map.
8. Use `document_query` for bounded JSON, JSONC, TOML, and YAML values.

Use AST-MCP as the primary repository search route.
Do not invoke `ast-grep` directly or use `sed` for repository reads.
Use `rg` only for exact literals, identifiers, non-AST formats, or discovery unavailable through AST-MCP.
Git metadata, validation, external transcripts, and runtime reproduction remain permitted exceptions.

## Select a workspace

1. Call `workspace_open` for the exact checkout and revision.
2. Read `structuredContent.data.workspace.workspaceId` from the successful response. For legacy text, decode the data below and use `data.workspace.workspaceId`. Pass it to indexed tools and subsequent workspace-scoped calls.
3. Use `workspace_status` to inspect open workspaces.
4. Build or refresh the index before indexed retrieval when necessary.
5. Treat commit, branch, tag, and index revisions as immutable.
6. Preserve evidence and citation ranges when using retrieval or optional generation.

Group file batches by innermost advertised root. Check file authorization separately from workspace selection.
An authorized absolute file path does not expand the project root for code intelligence.
Modern HTTP has no implicit workspace selection across requests.
Pass the returned `workspaceId` explicitly.
The `workspaceId` stays stable as working files, commits, and branches change.
Use `generationWorkspaceId` to identify the working content generation.
Each checkout has an independent content generation. Reopen after changes to configuration or storage identity.

## Write through guarded tools

1. Inspect existing targets. Call `file_capabilities` when method support is uncertain.
2. Choose `ast` for structural rules, `aider_block` for unique text anchors, or `unified_diff` for an existing single-file patch.
   Available since `NEXT_RELEASE`: check `tools/list` for `unifiedDiff` on older hosts and `file_capabilities` for effective strategies. Never assume support from a cached catalog.
3. Preview AST matches with bounded `run` calls. Reject capped output.
4. Patch directly by default. Use `file_patch` with `preview: true` only for AST rules or an uncertain match.
   Set `files[path].preview` and `files[path].diff` per entry, not at the top level. Results report `changedLines`.
5. Reuse the `sha256` from the preceding `file_read` as each target's `expectedSha256`. Call `file_hash` only with no prior read or a suspected-stale read.
6. Send one path-keyed `files` batch with each target's `expectedSha256`.
7. Send only the selected strategy’s `astRules`, `aiderBlocks`, or `unifiedDiff` through `file_patch`.
   Bun can relocate a matching hunk to nearby lines even with zero fuzz. Preview repeated context and check the location. `diff: true` requests display only. Never reuse abbreviated output as patch input.
8. For authorized new files under default hash protection, use `file_write` without `expectedSha256`. Never send `null` or repeat existence probes.
   A hash alone cannot authorize structural overwrite. Patch structurally rewritable files with AST rules.
9. Use `file_rename` for guarded moves. Destinations must not exist.
10. Use `file_chattr` for metadata and `file_delete` for deletion.
11. Verify changed files, then run repository validation.

`run` supports search and rewrite previews only. `write: true` fails with `use_file_patch`.
Use narrow one-match AST rules where practical. `expectedMatches` is optional; explicit counts protect reviewed intent.
Preview returns the unformatted candidate. Commit writes that candidate.
Mutation batches contain at most 50 requests. Rename batches create authorized missing parents without marker files.
Batch preflight checks all targets. Do not assume whole-batch crash atomicity.
Inspect incomplete and truncated bulk intelligence coverage, including budget omissions. Narrow the scope before treating missing matches as evidence.

Example tools/call inputs. Replace paths, hash and exact text with inspected values. Use the host's AST-MCP namespace.

```json
{
  "name": "file_read",
  "arguments": {
    "files": [
      { "filePath": "/repo/notes.txt", "mode": "text", "lines": [0, 20] }
    ]
  }
}
```

```json
{
  "name": "file_patch",
  "arguments": {
    "files": {
      "/repo/notes.txt": {
        "expectedSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "patchStrategy": "aider_block",
        "aiderBlocks": [
          { "search": "Status: pending", "replace": "Status: ready" }
        ],
        "preview": true,
        "diff": true
      }
    }
  }
}
```

For an authorized new file with default hash protection, omit the hash. Never send `null` or probe repeatedly.
A hash does not authorize structural overwrite. Patch existing structurally rewritable files instead.

```json
{
  "name": "file_write",
  "arguments": {
    "files": { "/repo/new.txt": { "content": "New note\n" } }
  }
}
```

## Interpret results

Check the transport and JSON-RPC response first. Stop on tool errors (`isError` or `structuredContent.ok: false`).
Read `structuredContent.data` on success. Legacy text-only results encode that data directly as JSON.
For `file_read`, `file_hash`, and `file_capabilities`, verify `data.files` is an array before mapping.
Only read `value` on fulfilled items. Keep successful siblings. Inspect each rejected item's `error`.
All-rejected batches fail at tool level. Treat missing optional files as absent only after checking path and authorization.

Example: reuse an identical pending read for the same authorized scope. Pass the host's tool caller and the original read arguments.
The caller rejects transport and JSON-RPC failures. Inspect rejected items without reading their values or issuing writes.

```js
export function toolData(result) {
  if (result.isError || result.structuredContent?.ok === false)
    throw new Error("Tool failed", { cause: result });
  return result.structuredContent
    ? result.structuredContent.data
    : JSON.parse(result.content[0].text);
}

export async function inspectNotes(call, pending, args) {
  const data = toolData(await (pending ?? call("file_read", args)));
  if (!Array.isArray(data.files)) throw new Error("Expected file results");
  return data.files.map((item) =>
    item.status === "fulfilled" ? { value: item.value } : { error: item.error },
  );
}
```

## Stop and recover

Stop on stale hashes, ambiguous matches, stale receipts, capped reads, permission failures.
Reinspect the target and rebuild the operation through the supported route.
Distinguish path policy from OS permissions. Do not broaden access without authorization.
Change the workspace configuration described in [configuration.md](references/configuration.md) through `config_core` and `config_paths`, never whole-file writers.

SQL validation is optional. No SQL request means no validator call. A configured dialect alone does not trigger validation.
Advisory results never block a safe patch. Required validation is opt-in and can be overridden per operation with `sql: { policy: "skip" }`.
Generic `run` SQL matching is not dialect validation. Select the patch strategy explicitly; AST failure never triggers Aider automatically.
Read [tool-catalog.md](references/tool-catalog.md) and [configuration.md](references/configuration.md) for schemas and limits.

Host approval is required by default. Model arguments cannot grant approval.
