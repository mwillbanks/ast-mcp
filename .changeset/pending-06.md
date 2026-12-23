---
"@mwillbanks/ast-mcp": patch
---

Emit repo-relative scan, intelligence, and file-tool result paths (batch keys, `filePath` fields, `file_hash`, capabilities, rename destinations, and created/removed directory lists) when a workspace is selected, with no `../` segments, and resolved-absolute paths without one; file-tool results under a workspace also echo `workspaceId` so relative paths can be re-supplied on the next call. Available since NEXT_RELEASE.
