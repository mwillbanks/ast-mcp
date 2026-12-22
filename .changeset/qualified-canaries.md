---
"@mwillbanks/ast-mcp": patch
---

Bundle Bun 1.5 with ahead-of-time compilation and trimmed builds. Publish fully qualified canaries through Changesets. Available since NEXT_RELEASE.

## Details

## Native builds

Standalone builds use Bun 1.5.0 ahead-of-time compilation and trim unused runtime features. The executable is `ast-mcp` on macOS and Linux, and `ast-mcp.exe` on Windows. The installer updates hooks that still reference the previous packaged executable. Available since NEXT_RELEASE.

## Continuous canary releases

Each canary uses the full source commit in its version. Install the latest qualified build with `npm install @mwillbanks/ast-mcp@canary`. Stable installs continue to use `latest`.

Canary builds preserve pending release notes. Stable releases retain the original pull request and author links during verification and recovery. Available since NEXT_RELEASE.
