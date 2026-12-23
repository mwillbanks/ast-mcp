---
"@mwillbanks/ast-mcp": minor
---

Add the `text_search` tool: literal (or regex) line search without AST parsing, returning 1-based `path:line:column` matches with scan coverage and a continuation cursor for truncated results. Oversized and binary files are reported under scan omitted paths by reason instead of failing the call. Available since NEXT_RELEASE.

## Details

## Text search

The new `text_search` tool finds literal text line by line without AST parsing, returning 1-based `path:line:column` matches with scan coverage. Set `regex: true` for a regular expression; matching is case-sensitive by default. Oversized and binary files are reported under scan omitted paths by reason instead of failing the call. Available since NEXT_RELEASE.
