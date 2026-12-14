# Lean, Honest AST-MCP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make AST-MCP's everyday search/read/batch/patch surface lean, complete-or-honest, and one-call effective for agents, measured against a native-tool baseline on zenlev-shaped fixture tasks.

**Architecture:** Phase 1 fixes the live-scan intelligence core (partial budgets, continuation, relative paths), adds a streaming literal `text_search`, and makes `file_read` lean with match-lines and per-item batch outcomes. Phase 2 simplifies patch ceremony (docs first) and gated index-backed native serving only if benchmarks miss. Each task is independently testable; fixture benchmarks gate Phase 1.

**Tech Stack:** TypeScript (Bun), MCP SDK tool registration (`src/tools/`), existing AST worker/compute pipeline, existing test layout (`tests/` mirrors `src/`), existing validation scripts (`tools:check`, `templates:check`, `evals:check`).

**Spec:** docs/superpowers/specs/2026-12-11-lean-honest-ast-mcp-design.md

## Global Constraints

- No new runtime dependency in v1; `text_search` is an in-process streaming scan (revisit only on benchmark evidence).
- Additive schema fields only (`ast-mcp.*.v1` shapes); no breaking removals.
- Resource ceilings stay as DoS guards (`MAX_SOURCE_BYTES`, `MAX_REQUEST_BYTES`, `scan_limit`); fix effective defaults and continuation, do not remove bounds.
- Hash enforcement, preview receipts, and path policy never weaken; server rehashes at mutation regardless of client-supplied sha.
- Native `search`/`callers`/`impact`/`run` stay live-scan in Phase 1 (decided); index-backed native serving is Phase 2, design-first, benchmark-gated.
- Tests mirror `src/` under `tests/`; cross-domain fixtures in `tests/integration/`, shared fixtures in `tests/fixtures/`.
- Public behavior changes ship website docs plus `website/content/release-drafts/NEXT_RELEASE.mdx` and `CHANGELOG.md` entries marked `Available since NEXT_RELEASE`.
- Run `bun run check` for task completion; `bun run check:coverage` before any push.
- Conventional commits, one per task.

## Review Focus

- Binary, unreadable, or >2MB files inside `text_search`/batch reads: expect omitted-by-reason / per-item errors, never a whole-call throw. Pinned in Tasks 5 and 6.
- Invalid regex, and abort signals firing mid-scan in match-lines/`text_search`: expect typed errors (`invalid_pattern` / `aborted`) with sibling results intact. Pinned in Tasks 4 and 6.
- Dirty tree where files changed after the index generation: Phase 1 native live-scan results must be unaffected; only index-backed results carry (now visible) staleness. Pinned in Tasks 2 and 8.
- Match explosion from minified/generated files: limits bite, `truncated:true`, continuation offered, output byte-bounded. Pinned in Tasks 2 and 6.
- Paths outside the opened root, and servers launched from a temp cwd: `displayPath` falls back to absolute, never `../` segments, path policy unchanged. Pinned in Task 1.

---

### Task 1: Repo-relative display paths (`displayPath`)

**Files:**

- Modify: `src/tools/code-intelligence.ts` (`relative()` helper and its `loadFiles`/result call sites)
- Test: `tests/tools/code-intelligence.test.ts` (add cases), new `tests/tools/display-path.test.ts`

**Interfaces:**

- Consumes: nothing.
- Produces: `export function displayPath(root: string, file: string, checkoutRoot?: string): string` in `src/tools/code-intelligence.ts`. Inside `checkoutRoot` -> repo-relative POSIX; else inside `root` -> relative POSIX; else absolute `file`. Never contains `../` segments. Task 6 and Task 3 consume this.

- [ ] **Step 1: Write failing tests**

In `tests/tools/display-path.test.ts`, import `displayPath` and assert:
`displayPath("/tmp/srv", "/repo/src/a.ts", "/repo") === "src/a.ts"`;
`displayPath("/repo", "/repo/src/a.ts") === "src/a.ts"`;
`displayPath("/tmp/srv", "/elsewhere/a.ts", "/repo") === "/elsewhere/a.ts"` (outside-root fallback, Review Focus 5);
no result starts with `../` for cwd-unrelated roots.

- [ ] **Step 2: Run to verify failure**

Run: `bun test tests/tools/display-path.test.ts`
Expected: FAIL (export does not exist).

- [ ] **Step 3: Implement `displayPath` and rewire call sites**

Add the exported helper beside `relative()`; replace `relative(root, ...)` emissions in `loadFiles` (unsupported, scan-limit, budget-path lists) and result paths with `displayPath(root, file, workspace?.checkoutRoot)`. Keep internal absolute paths untouched — display only.

- [ ] **Step 4: Run tests**

Run: `bun test tests/tools/display-path.test.ts tests/tools/code-intelligence.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/tools/code-intelligence.ts tests/tools/display-path.test.ts tests/tools/code-intelligence.test.ts
git commit -m "fix(tools): emit repo-relative result paths"
```

### Task 2: Honest completeness, partial budgets, continuation

**Files:**

- Modify: `src/tools/code-intelligence.ts` (`loadFiles` exact-file path, scan coverage assembly)
- Modify: `src/tools/code-intelligence-worker.ts`, `src/tools/code-intelligence-compute.ts`, `src/tools/code-intelligence-cache.ts` (locate the parse-transfer budget that throws `intelligence_budget_exceeded`; the `1_000_000` at compute `:644` is the result budget — do not conflate)
- Modify: `src/tools/intelligence-output.ts` (`CommonIntelligenceDataSchema` scan fields, additive)
- Test: `tests/tools/bulk-budget-results.test.ts`, `tests/tools/code-intelligence.test.ts`

**Interfaces:**

- Consumes: Task 1 `displayPath`.
- Produces: `ScanCoverage.continuation?: { cursor: string; remaining: number }` (additive) on search-like results; contract: `total:0` implies `exhaustive:true`, else `scan.omitted` counts > 0 with `suggestedNextCall`. Task 6 mirrors this scan shape.

- [ ] **Step 1: Write failing tests**

Add to `bulk-budget-results.test.ts`: (a) single-file pattern search over a generated >128KB fixture returns items (possibly `truncated:true`), never throws `intelligence_budget_exceeded`; (b) broad search with tiny budget returns `exhaustive:false`, `scan.omitted` > 0, non-empty `suggestedNextCall`, and a `continuation` whose follow-up call returns the remaining candidates without re-scanning parsed files; (c) dirty-tree case (Review Focus 3): modify a file after scan setup, re-run live `search`, result reflects current content.

- [ ] **Step 2: Run to verify failure**

Run: `bun test tests/tools/bulk-budget-results.test.ts`
Expected: FAIL on (a) budget throw and (b) missing continuation.

- [ ] **Step 3: Implement**

In `loadFiles`, remove the exact-file rethrow: on budget error for `exactFile`, keep partial facts and mark the file partial (existing `facts.partial` path). Raise/reshape the parse-transfer budget so the fixture scans finish; keep `MAX_REQUEST_BYTES`/`MAX_SOURCE_BYTES` ceilings. When aggregate budget still binds, emit `continuation` (cursor = opaque encoded index into `selectedEligible`, following the GraphBudget cursor precedent in `src/tools/intelligence.ts`) plus `remaining`. Add the additive schema fields.

- [ ] **Step 4: Run tests**

Run: `bun test tests/tools/bulk-budget-results.test.ts tests/tools/code-intelligence.test.ts tests/tools/code-intelligence-compute.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/tools/code-intelligence.ts src/tools/code-intelligence-worker.ts src/tools/code-intelligence-compute.ts src/tools/code-intelligence-cache.ts src/tools/intelligence-output.ts tests/tools/bulk-budget-results.test.ts tests/tools/code-intelligence.test.ts
git commit -m "fix(tools): partial budget results with continuation"
```

### Task 3: Lean `file_read` (`includeCapabilities` opt-in)

**Files:**

- Modify: `src/runtime/file-read.ts` (`FileReadRequest`, `readFileWithSignal`)
- Modify: `src/tools/files.ts` (`readTarget` schema, `file_read` description)
- Test: `tests/runtime/file-read.test.ts`, `tests/runtime/file-read-modes.test.ts`

**Interfaces:**

- Consumes: Task 1 `displayPath` for the `filePath` field when a workspace/root is known.
- Produces: `FileReadRequest.includeCapabilities?: boolean` (default `false`); `FileReadResult.capabilities` present only when requested. Explicit `mode:"text"` skips capability inspection entirely; `auto`/`ast` still resolve internally but omit from payload unless requested.

- [ ] **Step 1: Write failing tests**

Assert: default read result has no `capabilities` key and still carries `sha256`/`content`; `includeCapabilities:true` result deep-equals today's shape including `capabilities`; explicit text-mode read of a source file succeeds with `resolvedMode:"text"` and no `capabilities`.

- [ ] **Step 2: Run to verify failure**

Run: `bun test tests/runtime/file-read.test.ts tests/runtime/file-read-modes.test.ts`
Expected: FAIL (`capabilities` present by default).

- [ ] **Step 3: Implement**

Add the field to the request interface and zod schema; thread it through `readFileWithSignal`; compute capabilities only when (mode is `auto`/`ast`) or requested; include in result only when requested. Update the tool description sentence "Each result includes capabilities..." to the opt-in wording. Error path in `assertReadMode` may still embed capabilities.

- [ ] **Step 4: Run tests**

Run: `bun test tests/runtime/file-read.test.ts tests/runtime/file-read-modes.test.ts tests/runtime/file-capabilities-v2.test.ts tests/tools/files.test.ts`
Expected: PASS (update any existing assertions that assumed always-present capabilities).

- [ ] **Step 5: Commit**

```bash
git add src/runtime/file-read.ts src/tools/files.ts tests/runtime/file-read.test.ts tests/runtime/file-read-modes.test.ts tests/runtime/file-capabilities-v2.test.ts tests/tools/files.test.ts
git commit -m "feat(read): lean file_read, capabilities on request"
```

### Task 4: Match-lines read mode

**Files:**

- Modify: `src/runtime/file-read.ts` (`FileReadRequest.match`, `FileReadResult.matches`, line collector)
- Modify: `src/tools/files.ts` (`readTarget` schema)
- Test: `tests/runtime/file-read-modes.test.ts`, `tests/runtime/file-read-cancellation.test.ts`

**Interfaces:**

- Consumes: Task 3 request/result shapes.
- Produces: `match?: { pattern: string; regex?: boolean; caseSensitive?: boolean; contextLines?: number; maxMatches?: number }` (defaults: literal, case-sensitive, context 0, matches capped by output bytes). Result gains `matches: Array<{ line: number; column: number; text: string }>` (1-based) and `content` holds matched lines ± context, de-overlapped, in file order. Invalid regex -> error code `invalid_pattern` with `suggestedNextCall` naming literal mode.

- [ ] **Step 1: Write failing tests**

Assert: match over a generated >128KB file returns every hit in one call with exact 1-based line/column; zero hits -> `matches: []`, `truncated:false`, no error; `contextLines:1` includes neighbours once (no duplicates on overlapping context); invalid regex (Review Focus 2) rejects with `invalid_pattern`; abort signal mid-scan rejects `aborted` (pattern from `file-read-cancellation.test.ts`); limits bite with `truncated:true` (Review Focus 4).

- [ ] **Step 2: Run to verify failure**

Run: `bun test tests/runtime/file-read-modes.test.ts tests/runtime/file-read-cancellation.test.ts`
Expected: FAIL (`match` unsupported).

- [ ] **Step 3: Implement**

Stream lines via the existing collector machinery; check `signal` per chunk like surrounding loops; compile regex once with try/catch -> `invalid_pattern`; literal path uses `indexOf` respecting `caseSensitive`. Stop at `maxMatches`/byte cap setting `truncated:true`.

- [ ] **Step 4: Run tests**

Run: `bun test tests/runtime/file-read-modes.test.ts tests/runtime/file-read-cancellation.test.ts tests/runtime/file-read-streaming.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/runtime/file-read.ts src/tools/files.ts tests/runtime/file-read-modes.test.ts tests/runtime/file-read-cancellation.test.ts
git commit -m "feat(read): match-lines mode for large files"
```

### Task 5: Per-item batch outcomes for reads

**Files:**

- Modify: `src/runtime/file-read.ts` (`readFilesSafely`), `src/tools/files.ts` (`file_read` description)
- Audit (modify only if identical defect present): other batch handlers in `src/tools/files.ts`, `src/runtime/file-read.ts` (`file_hash` batch)
- Test: `tests/runtime/file-read.test.ts`

**Interfaces:**

- Consumes: Task 3 result shape.
- Produces: `readFilesSafely` returns `Array<{ status: "fulfilled"; value: FileReadResult } | { status: "rejected"; error: { message: string; code?: string; suggestedNextCall?: string } }>` in request order. Transport-level failures (abort) still reject the batch.

- [ ] **Step 1: Write failing test**

Batch of 3 reads with the middle path missing: resolves with 3 outcomes, middle `status:"rejected"`, siblings `fulfilled` with content (Review Focus 1). Abort case still rejects whole batch.

- [ ] **Step 2: Run to verify failure**

Run: `bun test tests/runtime/file-read.test.ts`
Expected: FAIL (batch rejects entirely today).

- [ ] **Step 3: Implement**

Replace `mapConcurrently` rejection propagation in `readFilesSafely` with settled capture per item (keep concurrency cap 4). Grep `Promise.all` across `src/tools/files.ts` + `src/runtime/file-read.ts`; align any other all-or-nothing batch to the same outcome shape; leave `file_write`/`file_patch`/`file_delete` untouched (already per-file).

- [ ] **Step 4: Run tests**

Run: `bun test tests/runtime/file-read.test.ts tests/tools/files.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/runtime/file-read.ts src/tools/files.ts tests/runtime/file-read.test.ts tests/tools/files.test.ts
git commit -m "feat(read): per-item batch outcomes"
```

### Task 6: `text_search` tool

**Files:**

- Create: `src/tools/text-search.ts` (`registerTextSearchTools`)
- Modify: `src/tools/code-intelligence.ts` (export a `resolveScanCandidates(input, signal)` wrapper over `requestedFiles`/`explicitPaths`/`requestRoot` for reuse; no behavior change)
- Modify: `src/tools/index.ts` (register after native code-intelligence tools, line ~45)
- Modify: `src/tools/intelligence-output.ts` (`TextSearchDataSchema`)
- Test: `tests/tools/text-search.test.ts`

**Interfaces:**

- Consumes: Task 1 `displayPath`; Task 2 scan-coverage/continuation shape; `resolveScanCandidates` from this task's refactor step.
- Produces tool `text_search`, input: `{ pattern: string; regex?: boolean /*false*/; caseSensitive?: boolean /*true*/; paths?: string[]; glob?: string; root?: string; lang?: string; languages?: string[]; scan_limit?: number; cursor?: string; maxMatchesPerFile?: number /*100*/; maxMatchesTotal?: number /*1000*/; workspaceId?: string; revision?: RevisionSelector }`. Output (`ast-mcp.text-search.v1`): `{ items: Array<{ path: string; line: number; column: number; text: string }>; total: number; truncated: boolean; exhaustive: boolean; scan: {...Task 2 shape}; generation; repository; revision; workspace }`. Lines/columns 1-based. Files over the streaming byte cap (reuse `MAX_SOURCE_BYTES`) count as `omitted.sourceSize`, never throw.

- [ ] **Step 1: Write failing tests**

Against a generated temp workspace: literal `30_000` in a >128KB file returns all hits in one call, exact line/column; regex mode + `caseSensitive:false` variants; binary file and >cap file appear in `omitted` with `exhaustive:false` and no throw (Review Focus 1, 4); invalid regex -> `invalid_pattern` (Review Focus 2); match flood -> `truncated:true` + continuation returns remainder; result paths repo-relative (Review Focus 5).

- [ ] **Step 2: Run to verify failure**

Run: `bun test tests/tools/text-search.test.ts`
Expected: FAIL (tool not registered).

- [ ] **Step 3: Implement**

Refactor-export `resolveScanCandidates`; stream each candidate line-by-line (no AST parse), honour `signal`, revision reads via existing `sourceFor` path where applicable, limits above. Register tool + output schema; add to `src/tools/index.ts`.

- [ ] **Step 4: Run tests + reference gate**

Run: `bun test tests/tools/text-search.test.ts && bun run tools:reference`
Expected: PASS; tool reference regenerated includes `text_search` (commit regenerated files if the script writes them).

- [ ] **Step 5: Commit**

```bash
git add src/tools/text-search.ts src/tools/code-intelligence.ts src/tools/index.ts src/tools/intelligence-output.ts tests/tools/text-search.test.ts
git commit -m "feat(tools): add text_search literal/regex search"
```

### Task 7: Fixture benchmark gate (zenlev-shaped tasks)

**Files:**

- Create: `tests/integration/lean-surface.test.ts`
- Create: `scripts/benchmark/benchmark-lean-surface.ts`, `scripts/benchmark/lean-surface-baseline.json`
- Modify: `package.json` (script `lean:measure`)

**Interfaces:**

- Consumes: Tasks 1-6, 8 outputs.
- Produces: integration tests + committed baseline JSON `{ task: { calls, wallMs, outputBytes } }`. Per-task call targets (native parity): literal-search-large-file = 1, broad-symbol-search = 1 (+1 continuation only if truncated), same-file-callers = 1, match-lines-read = 1, partial-batch = 1, patch-from-read-sha = 2 (read, patch; no `file_hash`).

- [ ] **Step 1: Write failing integration test**

Generate a temp workspace (programmatically, no committed 128KB fixture): big test file with many literal hits, same-file caller, >200 scanned files, one unreadable batch member. Assert each task completes within its call target above and zero false-empty results (`total:0` only when `exhaustive:true`).

- [ ] **Step 2: Run to verify failure**

Run: `bun test tests/integration/lean-surface.test.ts`
Expected: FAIL before Tasks 1-6 land; run this task after them so it passes first time — if it fails, fix the owning task, not the targets.

- [ ] **Step 3: Implement benchmark script**

`benchmark-lean-surface.ts` drives the same fixture through the registered tools in-process, records calls/wall/output bytes per task, writes baseline JSON, exits non-zero if any task exceeds its call target or regresses >20% bytes vs baseline.

- [ ] **Step 4: Run gate**

Run: `bun test tests/integration/lean-surface.test.ts && bun run lean:measure`
Expected: PASS; baseline JSON committed. If wall/output missed targets broadly, stop: that is the Phase 2 index-backed-serving trigger (`spec`) — record it in the PR/task notes, do not improvise serving here.

- [ ] **Step 5: Commit**

```bash
git add tests/integration/lean-surface.test.ts scripts/benchmark/benchmark-lean-surface.ts scripts/benchmark/lean-surface-baseline.json package.json
git commit -m "test(bench): zenlev-shaped lean-surface gate"
```

### Task 8: Index freshness surfacing (WP5)

**Files:**

- Modify: `src/intelligence/workspace/tools.ts` (`workspace_open`, ~line 22)
- Modify: `src/tools/index.ts` (pass optional intelligence service into `registerWorkspaceTools`)
- Test: `tests/integration/workspace-open-index-surface.test.ts` (new)

**Interfaces:**

- Consumes: intelligence service `indexStatus(workspace, input, signal)` (existing, `src/tools/intelligence.ts`).
- Produces: additive `workspace.index: { available: true; generationId: string | null; status: string; stale: boolean } | { available: false }` on `workspace_open` data (best-effort try/catch; never fails open). When stale/pending and service present, fire-and-forget `index({ action: "refresh" })` with failures swallowed. Native tools unchanged (live-scan).

- [ ] **Step 1: Write failing test**

Open a temp workspace with no index: response carries `index.available:false`, open still succeeds. Open with a stale generation: `stale:true` surfaced (Review Focus 3 — flagged, native results unaffected).

- [ ] **Step 2: Run to verify failure**

Run: `bun test tests/integration/workspace-open-index-surface.test.ts`
Expected: FAIL (no `index` field).

- [ ] **Step 3: Implement**

Thread the optional service through registration (absent in shared/http contexts lacking it -> `available:false`); best-effort status read; background refresh kickoff only.

- [ ] **Step 4: Run tests**

Run: `bun test tests/integration/workspace-open-index-surface.test.ts tests/tools/intelligence-lifecycle.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/intelligence/workspace/tools.ts src/tools/index.ts tests/integration/workspace-open-index-surface.test.ts
git commit -m "feat(workspace): surface index freshness at open"
```

### Task 9: Patch ceremony simplification (Phase 2)

**Files:**

- Modify: `templates/AGENTS.md` (Guard step 4), `templates/skills/ast-mcp/SKILL.md` (mirrored guidance)
- Modify only on evidence: `src/patch/engine.ts` (preview-receipt TTL)
- Test: `tests/tools/files.test.ts` (stale read-sha rejected), `tests/patch/` (existing receipt tests if TTL changes)

**Interfaces:**

- Consumes: Task 3 (`file_read` always returns `sha256`), existing `file_patch` enforcement.
- Produces: guidance "reuse the sha256 from the preceding `file_read`; call `file_hash` only with no prior read or a suspected-stale read". Direct patch remains the default; preview only for AST rules.

- [ ] **Step 1: Write failing test**

Read a temp file, patch with the read-returned sha (no `file_hash` call): succeeds. Patch with the pre-edit sha after an external change: rejected, file untouched.

- [ ] **Step 2: Run to verify failure**

Run: `bun test tests/tools/files.test.ts`
Expected: PASS already for enforcement — this pins it before docs change the recommended flow (test added first regardless).

- [ ] **Step 3: Implement**

Update both templates; run `bun run templates:sync && bun run templates:check`. Receipt TTL: grep churn evidence in evals/benchmark notes from Task 7; change TTL in `src/patch/engine.ts` only if churn observed, with its existing tests updated; otherwise docs-only (record decision in commit body).

- [ ] **Step 4: Run tests**

Run: `bun test tests/tools/files.test.ts tests/patch/ && bun run templates:check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add templates/AGENTS.md templates/skills/ast-mcp/SKILL.md src/patch/engine.ts tests/tools/files.test.ts
git commit -m "docs(templates): reuse read sha256 for patching"
```

### Task 10: Docs, tool reference, release notes (Phase 2)

**Files:**

- Modify: website tool reference (regenerated by `bun run tools:reference`; hand-edit source only if the script reports a missing page)
- Modify: `website/content/release-drafts/NEXT_RELEASE.mdx`, `CHANGELOG.md`
- Test: `bun run tools:check`, `bun run prose:check`

**Interfaces:**

- Consumes: Tasks 1-9 surfaces.
- Produces: reference entry for `text_search`, lean-`file_read`/match-lines/batch-outcome docs, `NEXT_RELEASE` bullets: text_search added; file_read lean default (capabilities opt-in); match-lines mode; per-item batch outcomes; continuation paging; `Available since NEXT_RELEASE` on each behavior change.

- [ ] **Step 1: Write the failing gate**

Run: `bun run tools:check`
Expected: FAIL until reference regenerated for `text_search` (Task 6 may have pre-generated; re-run to confirm).

- [ ] **Step 2: Regenerate + write docs**

Run `bun run tools:reference`; add user-guide/reference prose for the new/changed surfaces; add NEXT_RELEASE + CHANGELOG entries per spec wording.

- [ ] **Step 3: Verify full gate**

Run: `bun run check`
Expected: PASS (tools/templates/prose/lint/tests). Then `bun run check:coverage` before push, per repo workflow.

- [ ] **Step 4: Commit**

```bash
git add website CHANGELOG.md
git commit -m "docs: document lean honest agent surface"
```
