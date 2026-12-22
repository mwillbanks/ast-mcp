---
"@mwillbanks/ast-mcp": patch
---

Bundle Bun 1.5 with ahead-of-time compilation and trimmed builds. Publish fully qualified canaries through Changesets. Available since NEXT_RELEASE.

## Details

## Native builds

Standalone builds use Bun 1.5.0 ahead-of-time compilation and trim unused runtime features. The installer updates hooks that still reference the previous packaged executable. Available since NEXT_RELEASE.

## Continuous canary releases

Each canary uses the full source commit in its version. Install the latest qualified build with `npm install @mwillbanks/ast-mcp@canary`. Stable installs continue to use `latest`.

Changesets generates the stable release candidate from qualified changes without consuming pending release notes during canary builds. Available since NEXT_RELEASE.
