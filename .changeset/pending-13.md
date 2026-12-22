---
"@mwillbanks/ast-mcp": patch
---

Refresh dependencies to their latest releases: MCP SDK 2.5.0 (opt-in OpenTelemetry, off by default), refreshed ast-grep grammars, PostHog 6.9.2, fallow 3.58.0, and website fumadocs-core/ui 16.20.5 with fumadocs-mdx 16.1.2 (Macro API migration); Vale 3.31.0 and the pinned hk revision in `mise.toml` also refresh; configs pinning older grammar versions now load and fall back to bundled grammars. Available since NEXT_RELEASE.

## Details

## Dependency refresh

Runtime and website dependencies move to their latest releases. The MCP SDK 2.5.0 adds opt-in OpenTelemetry, custom logging, and experimental extensions. This server does not enable OpenTelemetry, so telemetry stays off. Tool-result negotiation keeps its current behavior.

The docs site moves to the fumadocs-mdx 16 Macro API. Collections now live in `src/lib/collections.ts` and compile through the Bun plugin at import time. Vale 3.31.0 and the pinned hk revision in `mise.toml` also refresh. Existing configs that pin older grammar versions now load and fall back to bundled grammars instead of failing validation. Available since NEXT_RELEASE.
