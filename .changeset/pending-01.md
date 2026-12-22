---
"@mwillbanks/ast-mcp": patch
---

Make `file_read` lean by default: capabilities are included only when `includeCapabilities` is true; every result still carries the streaming whole-file SHA-256. Available since NEXT_RELEASE.

## Details

## Lean reads, match lines, and per-item batch outcomes

`file_read` is lean by default: results carry content, the streaming whole-file SHA-256, size, and slice coverage, and include capabilities only when the request sets `includeCapabilities: true`. Available since NEXT_RELEASE.

For large files, a `match` request returns only the matching lines (with optional `contextLines`) plus a `matches` array instead of a blind slice; zero matches returns empty `matches`, not an error. Available since NEXT_RELEASE.

`file_read`, `file_capabilities`, and `file_hash` return one settled outcome per request in request order (`{status:'fulfilled',value}` or `{status:'rejected',error:{message,code?,suggestedNextCall?}}`), so one bad file never loses sibling results. If every item rejects, the call itself errors with the first item's error. Abort still rejects the whole call. Available since NEXT_RELEASE.

Reuse the `sha256` returned by `file_read` directly as `expectedSha256` when patching; `file_hash` remains for standalone hashing. Available since NEXT_RELEASE.
