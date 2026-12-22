---
"@mwillbanks/ast-mcp": patch
---

Supporting scans carry only a top-level `cursor` when truncated or windowed, instead of re-scanning from zero. Available since NEXT_RELEASE.

## Details

## Continuation paging and index surfacing

Supporting scans carry only a top-level `cursor` when truncated or windowed, so callers can page the remainder instead of re-scanning from zero. Available since NEXT_RELEASE.

`workspace_open` returns a best-effort `workspace.index` summary without blocking on indexing, and kicks a background refresh when the index is stale or pending. Available since NEXT_RELEASE.

Scan, intelligence, and file-tool result paths (batch keys, `filePath` fields, `file_hash`, capabilities, rename destinations, and created/removed directory lists) are repo-relative when a workspace is selected, with no `../` segments, and resolved-absolute without one; file-tool results under a workspace also echo `workspaceId` so the relative paths can be re-supplied on the next call. Available since NEXT_RELEASE.

The top-level `cursor` is absent when the page itself was truncated, so following it cannot skip lost items. Available since NEXT_RELEASE.

- Note bare `ast-mcp` with piped stdin now prints a stderr hint to use `ast-mcp mcp`; stdout help is unchanged. Available since NEXT_RELEASE.
