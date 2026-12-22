---
"@mwillbanks/ast-mcp": patch
---

Return one settled outcome per request for `file_read`, `file_capabilities`, and `file_hash` (`{status:'fulfilled',value}` or `{status:'rejected',error:{message,code?,suggestedNextCall?}}`), so one bad file never loses sibling results. If every item rejects, the call itself errors with the first item's error. Available since NEXT_RELEASE.
