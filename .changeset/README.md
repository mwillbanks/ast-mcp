# Release intent

Run `bun run changeset` and select a patch, minor, or major bump for
`@mwillbanks/ast-mcp`. Describe the user-visible change in one paragraph.
For changes without a release impact, run `bun run changeset --empty`.
Commit the generated Markdown file with the change.

Only the root package participates in version planning. The six native
packages share its version during packaging. Canary builds version a
temporary copy and leave all pending changesets for the stable release.

Add a new Markdown file and increase the total changeset count relative
to the merge base. Renames and replacements alone do not qualify.

Use a distinct summary for each change. Add one optional `## Details`
heading after the summary. Put examples, tables and fenced Mermaid
diagrams below it. Close every fence. Do not use HTML or executable MDX.
Mark new behavior with `Available since NEXT_RELEASE` in the guide and
notes. Use `Deprecated since` or `Removed since` for lifecycle changes.

The website prebuild generates the ignored `NEXT_RELEASE.mdx` preview.
Only the release PR consumes pending files and generates the versioned
page and changelog. Do not edit historical releases.
