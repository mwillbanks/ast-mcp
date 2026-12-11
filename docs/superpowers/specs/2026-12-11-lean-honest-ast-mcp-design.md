# Lean, honest AST-MCP: pain-free agent coding surface

Date: 2026-12-11
Status: design for approval
Source evidence: ast-mcp-performance-review.md (read-only review of a 4-file diff in
zenlev: ~30 execute-wrapped calls, several failures/empties, est. 3-5x calls and
5-10x wall-clock/token cost vs native grep/read), reproduced live in this repo.

## Intent and why

An agent should be able to search, find, read, patch, create, and delete code
through AST-MCP as painlessly as with native tools, and faster/safer where AST
structure helps. Today agents hit budget aborts, truncated scans that look like
"absent", metadata bloat on every read, mangled paths, all-or-nothing batches,
and ceremonial extra round-trips (discovery search, separate file_hash). The
result is slower sessions and false conclusions. This design makes the common
operations lean, complete-or-honest, and batched server-side, measurable
against a native-tool baseline.

## Goals

1. Literal questions ("30_000", "indexWhere", test titles) answered in one call
   with path:line:col, exhaustive or explicitly partial.
2. No silent empties: every search-like result distinguishes "parsed, no match"
   from "not scanned", with counts and a next step. total:0 + exhaustive:false
   without unscanned accounting is a contract violation.
3. Single large files (128KB test files and up) searchable and readable without
   manual line-range paging guesses.
4. Reads lean by default: content + sha256; capabilities only on request.
5. Server-side batches return per-item results/errors; one bad item never
   destroys sibling results.
6. Repo-relative paths in all results; never ../ mangling.
7. Patch flow needs no separate file_hash round-trip after a read (server
   re-hashes at mutation time; supplied hashes remain enforced).
8. Index freshness surfaced wherever index-backed results are used, never
   silent; native tools live-scan in Phase 1 and continue per-file (with
   continuation) instead of aborting on aggregate budget.
9. Measured: replay fixture tasks (mirroring the zenlev review) show calls,
   wall time, and output bytes at or better than the recorded native baseline,
   with zero false-empty results.

## Non-goals

- Rewriting host Code Mode: the search() schema dumps and Promise.all wrapper
  semantics live in the host (OpenCode etc.), not this server. Mitigation here
  is fewer, bigger server calls and lean descriptions/templates.
- Blocking synchronous indexing at workspace_open.
- A unified mega-tool replacing the existing tool set (hurts discovery, breaks
  evals/scripts/contracts).
- Removing safety: hash enforcement, preview receipts, and path policy stay.
  Defaults change; protections do not weaken.

## Anti-goals (failure even if it "works")

- Returning faster but wrong/incomplete results presented as complete.
- Fixing the review session by telling agents to use native tools (approach C;
  rejected — concedes AST-MCP as the primary surface).
- New config knobs/templates for their own sake; every default must earn its place.

## Constraints

- Existing contracts: output schemas are versioned (ast-mcp.*.v1); additive
  fields preferred over breaking removals. check-tool-reference and
  templates:check gates must pass (bun run tools:check).
- Tests mirror src/ under tests/; cross-domain in tests/integration/.
- Public behavior changes need website docs + NEXT_RELEASE notes
  (website/content/release-drafts/NEXT_RELEASE.mdx, CHANGELOG.md) with
  "Available since NEXT_RELEASE".
- No new runtime dependency unless evals prove the in-process path too slow
  (see Builder calls).
- Host approval still required for mutations per ast-mcp.toml policy.

## Approaches considered

A. Lean, honest AST-MCP as the default surface (CHOSEN, phased).
   Fix the server: text_search, honest completeness, lean reads, server-side
   per-item batching, relative paths, index surfacing, simpler patch ceremony.
   Biggest change; fully meets the goal; cannot fix host wrapper itself.

B. Minimal honesty patch only. Smallest diff (paths, metadata opt-out,
   completeness labels, partial budget hits) but literal search and large-file
   paging pain remain. Rejected: does not reach "find everything, pain-free".

C. Native-first routing. Bless native grep/read/edit for literal/large/diff
   work, AST-MCP only where structural. Fastest relief, near-zero server work,
   but concedes the primary-surface goal and depends on host equivalents.
   Rejected as the strategy; elements (route by task shape) survive inside A
   via text_search and match-lines reads.

Dropped: unified mega-tool; blocking sync index at open.

## Evidence mapped to mechanisms (current code)

- False-empty search: loadFiles in src/tools/code-intelligence.ts caps
  scan_limit (default 500), MAX_REQUEST_BYTES 16MB, and the worker parsed-facts
  transfer budget aborts the scan; multi-file scans break with remaining
  candidates listed only as omitted paths. Live repro: src/ search parsed
  14/263 files, total 0, truncated true.
- Single-file budget abort: exactFile path rethrows intelligence_budget_exceeded
  from cpu.parse (code-intelligence.ts loadFiles; worker/compute budget),
  so a 128KB file yields an error instead of partial facts/matches, even though
  facts.partial handling exists for the multi-file path.
- Path mangling: relative(root, ...) where root comes from requestRoot():
  workspace checkoutRoot if a workspace is selected, else config projectRoot,
  which falls back to the server launch cwd (src/config/registry.ts
  projectRoot ?? launchCwd). Host-launched servers sit in a temp cwd, hence
  ../../Volumes/... paths.
- Metadata bloat: FileReadResult.capabilities is populated unconditionally in
  src/runtime/file-read.ts (readFileWithSignal always inspects capabilities)
  and every result carries it; ~1/3-1/2 of small-slice payloads. inspect cost
  is also paid on every read.
- Batch all-or-nothing (server side): readFilesSafely uses mapConcurrently +
  Promise.all; one rejection loses all sibling reads. Same audit needed for
  other batch entries (file_patch already reports per-file results).
- No literal search: src/tools has no text/grep tool; search is an AST-fact
  index (src/tools/code-intelligence*.ts) within parse budgets.
- Index exists but invisible, and retrieve-only: index/index_status tools
  (src/tools/intelligence.ts) with strictRead defaulting to permitting stale
  generations; committed-retrieval lanes (src/server/committed-retrieval-
  lanes.ts) wrap only retrieve (commit revisions, semantic:false), while
  native code-intelligence tools always live-scan and have no strictRead
  input. Freshness is not surfaced on index-backed results either.
- Patch ceremony: file_patch enforces supplied expectedSha256 (safe to reuse
  the sha256 every file_read already returns; server rehashes at commit);
  preview receipts expire (src/patch/engine.ts previewReceipts) causing
  re-preview churn. Direct (non-preview) patch already commits in one call.
- Discovery tax is host-side: repo templates already document call shapes
  (templates/AGENTS.md, SKILL.md); dumps come from host search().

## Design (decided)

### Phase 1 — find, read, honesty (ship first)

WP1 Honest completeness + partial budget results.
- loadFiles: never throw intelligence_budget_exceeded for exactFile; return
  partial facts/matches with truncated:true and per-file partial flags.
- Raise/reshape parsed-facts budget so typical repo scans finish; when budget
  still binds, stop cleanly per-file (existing break) AND emit a continuation
  cursor/omitted count in scan coverage so the agent can page the remainder in
  one follow-up instead of re-scanning from zero.
- Every search/run/callers/impact result carries per-file status summary:
  parsed, parsed-no-match items are matches themselves; scan block gains
  omitted counts by reason (already partially present) plus scanned/total.
  Contract test: total:0 must imply exhaustive:true or carry unscanned>0 with
  suggestedNextCall.
- Serving path (decided, builder check): native search/callers/impact/run
  stay live-scan in Phase 1. The existing committed-retrieval lanes only wrap
  the retrieve tool (commit revisions, semantic:false); native tools have no
  strictRead input and always live-scan via loadFiles, so index-backed native
  serving would be a new query layer. Phase 1 therefore fixes live budgets
  and surfaces index freshness only (WP5). Gated Phase 2 trigger: if WP7
  benchmarks miss targets on live scan, first design index-backed native
  serving (result parity, stale/dirty-tree semantics, strictRead API), then
  build it as its own work package.

WP2 text_search tool.
- New registered tool (name builder-final but text_search expected):
  literal default, regex opt-in, caseSensitive default true, paths/glob/root
  like other intelligence tools, per-file and total match limits,
  maxBytes streaming per file (line scan, no AST parse), output items
  {path (repo-relative), line, column, text}, scan coverage block identical in
  shape to search (exhaustive, truncated, omitted by reason), per-file status.
- Implementation: in-process streaming scan over the same candidate inventory
  (requestedFiles/git ls-files path in code-intelligence.ts), respecting
  workspace revision reads where applicable. No rg binary dependency in v1;
  add rg fast-path only if WP7 benchmarks on large fixtures miss targets
  (builder call, see below).
- Register output schema in intelligence-output.ts, tool reference regen
  (tools:reference), website reference page.

WP3 Lean reads + match-lines + per-item batch errors.
- file_read: add includeCapabilities (default false). Default result:
  content, sha256, size, lines, truncated/hasMore, filePath (relative, WP4).
  Capabilities computed only when requested (also skips inspect cost);
  assertReadMode error path may still include capabilities.
- New read mode field: match: { pattern, literal?, contextLines?, maxMatches? }
  returning matching line ranges ± context instead of a blind slice; combinable
  with lines bounds. Zero matches returns empty ranges, not an error.
- readFilesSafely: per-item settled outcomes {ok:true,result}|{ok:false,error}
  in request order; batch succeeds if transport succeeds. Audit other batch
  tools (file_write/file_patch/file_delete already per-file) and align shapes.
- mode:"ast" results keep ast payload; capabilities opt-out applies equally.

WP4 Repo-relative display paths.
- Single displayPath() helper (in code-intelligence.ts, exported for file-read
  reuse): path inside checkoutRoot -> repo-relative POSIX; inside an opened
  workspace root -> relative to it; otherwise absolute. Never emit ../ segments.
- Apply to run/search/map/show/callers/impact outputs, scan omitted paths, and
  file_read/file_* filePath fields where a workspace/root is known.
- requestRoot fallback: when no workspace selected, infer root from the
  requested paths common ancestor (or git root discovery) instead of launch
  cwd projectRoot for display purposes; scanning scope unchanged.

WP5 Index surfacing at open/read.
- workspace_open response gains index summary (best-effort, non-blocking):
  generation id, freshness/status from index_status lane; kick background
  refresh when stale (existing index action lane), never block open on it.
- Index-backed results include generation/freshness fields already partially
  present (generation, revision in schemas) — ensure non-null/stale flagged
  consistently; builder to align schema additions additively.

WP7 (Phase 1 part) Fixture evals + benchmark gate.
- New integration fixture repo under tests/fixtures (or integration tasks):
  large test file >128KB with many literal hits; same-file caller; broad
  symbol search across >200 files; batch with one unreadable file.
- Contract tests: no false-empty; single-file search returns partial matches
  not budget error; text_search line/col exactness; lean read excludes
  capabilities by default and includes on request; batch partial failure
  preserves siblings; relative paths have no ../ when workspace known.
- Benchmark script (scripts/benchmark/, mirroring intelligence:measure
  baseline): run the zenlev-shaped tasks, record calls, wall time, output
  bytes; store baseline JSON; gate: no task worse than native-baseline targets
  set in the plan (numbers decided in writing-plans from measured baseline).

### Phase 2 — ceremony and polish

WP6 Patch ceremony simplification.
- Docs/templates first: after any file_read, pass its sha256 directly as
  expectedSha256; drop the separate file_hash step from templates/AGENTS.md
  and SKILL.md (file_hash tool remains for standalone hashing). Server already
  rehashes/enforces at mutation; add a test proving stale read-sha is rejected.
- Preview receipts: builder measures expiry churn in evals; smallest fix
  preferred (e.g. TTL bump or hash-unchanged fast re-commit); direct patch
  already single-call, so default guidance becomes patch directly, preview
  only for AST rules.
- error suggestedNextCall strings updated to the new one-call flows.

WP8 Templates, docs, release notes (both phases).
- templates/AGENTS.md + templates/skills/ast-mcp/SKILL.md (+ references if
  needed): new text_search and match-lines shapes, lean file_read note,
  batching guidance ("one server batch per step; partial failures return
  per-item"), then templates:sync + templates:check.
- Website: tool reference regen, user-guide section for text_search/lean
  reads, NEXT_RELEASE.mdx + CHANGELOG.md entries under NEXT_RELEASE with
  Available since NEXT_RELEASE. Note changed defaults (lean file_read,
  includeCapabilities opt-in) as behavior changes.

### Ownership / sequencing

- WP1+WP4 (same files: code-intelligence.ts) one owner, sequential.
- WP2 depends on WP4 displayPath + WP1 scan-shape; can start in parallel on a
  new file (src/tools/text-search.ts expected) importing shared helpers.
- WP3 touches src/runtime/file-read.ts + src/tools/files.ts; WP4's filePath
  change lands with WP3 to avoid double edits.
- WP5 touches src/tools/intelligence.ts + workspace_open output schema.
- WP7 tests land with each WP (contract tests per WP), benchmark gate closes
  Phase 1. WP6/WP8 docs/template updates close each phase; release notes once.

## Acceptance criteria

- bun run check (tools:check, templates:check, prose, lint, tests) green;
  bun run check:coverage before push per repo workflow.
- Review replay: the five zenlev-shaped fixture tasks complete in <= native
  baseline calls/time (targets fixed in plan), zero false-empty results,
  single 128KB file literal search returns all matches in one call.
- file_read default payload for a 20-line slice contains no capabilities key;
  includeCapabilities:true restores it byte-identical to today.
- Batch of 4 reads with 1 missing file returns 3 results + 1 per-item error
  in one call.
- No result path contains a ../ segment when a workspace is open.
- Patch after read succeeds using read sha256 with no file_hash call;
  stale sha still rejected (existing safety tests green).
- tools:reference regenerated; templates:check clean; NEXT_RELEASE + CHANGELOG
  entries present.

## Builder calls (left to the builder, with rationale)

- text_search engine: in-process streaming scan (chosen) vs rg subprocess.
  Revisit only if WP7 large-fixture timings miss targets; rg adds an install
  dependency and binary-resolution surface (src/runtime/binary-resolution.ts
  precedent exists if needed).
- Budget numbers (parsed-facts bytes, scan_limit default, continuation page
  size): tune from WP7 measurements, not guesses; keep MAX_* ceilings as DoS
  guards, raise effective defaults within them.
- Preview-receipt TTL/value: smallest change that removes churn per evals.
- Whether scan coverage gains a cursor field or reuses existing paging fields
  (GraphBudget cursor precedent in intelligence.ts) — additive schema only.
- Exact new-tool name and schema field names, following existing conventions
  (path:line:col items, scan block) so tools:reference stays mechanical.

## Risks

- Schema/default changes breaking host evals or downstream skill copies:
  mitigate with additive fields, templates:sync, evals:check, and calling out
  the one default flip (lean file_read) in release notes.
- Raising budgets reintroduces unbounded scans: ceilings stay; continuation
  paging replaces silent truncation.
- Deferred index-backed native serving: if Phase 1 live-scan benchmarks miss,
  Phase 2 must design parity/freshness semantics before building; do not
  bolt serving onto retrieve lanes ad hoc (shapes/semantics differ).
