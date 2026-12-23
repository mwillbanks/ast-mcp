---
"@mwillbanks/ast-mcp": patch
---

Move hooks and lint/check steps to hk: changed-file PR checks (`bun test --changed`, `fallow audit --changed-since`), Vale prose rules, conventional-commit and merge-conflict builtins, and no-LLM NVIDIA SkillEvaluator Tier 1 PR checks. Available since NEXT_RELEASE.

## Details

## hk-owned hooks and checks

Hooks and lint/check steps now run through hk, pinned in `mise.toml`. Pre-commit and pull-request checks run on changed files only; main and release runs use the full suite. Vale rules replace the removed prose checker scripts. Available since NEXT_RELEASE.
