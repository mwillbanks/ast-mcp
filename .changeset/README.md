# Release intent

Run `bun run changeset` and select a patch, minor, or major bump for
`@mwillbanks/ast-mcp`. Describe the user-visible change in one paragraph.
For changes without a release impact, run `bun run changeset --empty`.
Commit the generated Markdown file with the change.

Only the root package participates in version planning. The six native
packages share its version during packaging. Canary builds version a
temporary copy and leave all pending changesets for the stable release.
