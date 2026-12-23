---
"@mwillbanks/ast-mcp": patch
---

Breaking: remove source formatting (`[formatting]`, `[dependencies] dprint_binary`, and related environment overrides); patches and writes no longer auto-format, and removed keys are silently stripped at load. V1 migration deletes removed sections with a warning. Removed since NEXT_RELEASE.

## Details

## Breaking change: source formatting removed

Source formatting is removed. The `[formatting]` section, `[[formatting.formatters]]` entries, `[dependencies] dprint_binary`, and the `AST_MCP_DPRINT_CONFIG` and `DPRINT_BINARY` environment overrides no longer exist. `file_patch` and `file_write` no longer run formatters; run your own formatter on changed files. Removed keys are silently stripped at load; migration deletes them with a warning. The unused direct `sharp` dependency and its override are also removed. Removed since NEXT_RELEASE.

The installer now preserves comments in commented JSONC host configuration files it edits. Available since NEXT_RELEASE.
