---
"@mwillbanks/ast-mcp": patch
---

Add `file_read` match-lines reads: `match` returns matching lines with optional context and a `matches` array (`{line, column, text}`), with zero matches returning empty `matches` instead of an error. Available since NEXT_RELEASE.
