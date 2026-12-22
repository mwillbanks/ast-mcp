# Contributing to ast-mcp

Thanks for helping improve ast-mcp. Changes should preserve its core promise: repository access stays bounded, source inspection stays structural, and every write is deterministic, guarded, and reviewable.

## Prerequisites

- Bun 1.5.0, as specified in `package.json`
- mise, which installs the pinned Rust toolchain and hk from `mise.toml`
- native intelligence dependencies installed by `bun install`
- a checkout with no unrelated changes in files you plan to edit

Install dependencies:

```bash
mise install
bun install
bun install --cwd website
```

## Development workflow

Use the local entry points while developing:

```bash
bun run dev
bun run dev:http
```

Run `bun test tests/integration/mcp.test.ts` for stdio checks. Packaged stdio and HTTP checks use both Bun and npm by default. Install Node.js and npm for `bun test tests/integration/package-consumers.test.ts`, or set `AST_MCP_CONSUMER_INSTALLER=bun` to run only the Bun checks.
Run `bun run audit:deps` to audit the package and website lockfiles.

Use `bun run scripts/build/pack-npm.ts root <output.tgz>` to build the release archive with bundled ONNX Runtime. Its Linux x64 install verifies the CUDA 12 archive before extracting libraries. Set `ONNXRUNTIME_NODE_INSTALL=skip` for CPU-only npm installs. Bun consumers with Node.js on `PATH` can run `bun pm trust @mwillbanks/ast-mcp` to enable the packaged CUDA installer.

Tests mirror source domains beneath `tests/`; use `tests/integration/` for cross-domain behavior and `tests/tooling/` for repository tooling. Keep shared fixtures and helpers under `tests/fixtures/` and `tests/support/`. Application modules live under `src/config`, `src/cli`, `src/installer`, `src/http`, `src/server`, `src/hooks`, and `src/skills`, alongside `src/intelligence`, `src/runtime`, `src/patch`, and `src/tools`. Operational scripts are grouped under `scripts/build`, `scripts/release`, `scripts/validation`, `scripts/testing`, and `scripts/benchmark`; host-smoke implementation belongs under `scripts/testing`. Keep stdio output protocol-safe: server diagnostics belong on stderr, never stdout.

Validate locally before committing or pushing for CI. Treat CI as independent confirmation, not the primary debugging loop.

When a check exposes a defect, inspect the related domain for the same failure class. Add a reproducer, review sibling paths, and request an independent review before pushing again. After affected checks pass, freeze source and run `mise exec -- hk check --from-ref origin/main` before pushing. The full suite and per-file coverage gate run on main after merge. Do not mutate source during validation. Restart affected and downstream gates after an edit.

Keep unit tests deterministic. Real sleeps, timer promises, current-time reads, polling waits, and elapsed-time assertions are forbidden in unit tests and their helpers. Use `tests/support/mock-time.ts` for a fixed clock, timer adapters, virtual sleeps, and deferred phase gates. Advance virtual time explicitly after the operation reaches the relevant phase. Close owned resources before clock disposal; disposal rejects pending timers and always restores globals. The suite preload registers cleanup for every test file. Captured production timer functions must accept the fixture adapter or resolve the current scheduler dynamically.

Never assert exact hash, fingerprint, digest, or checksum values against generated output, goldens, or downloaded artifacts. Those point-in-time values change on every dependency or grammar upgrade and turn normal bumps into spurious failures. Golden comparisons normalize hash-derived fields on both sides with `tests/support/hash-fields.ts` and assert behavior (structure, ranges, symbols); assert hash shape separately where it matters. Derive expected versions and digests from the installed packages or lockfile under test instead of restating pinned literals. The language-pack catalog is generated from `bun.lock` and the installed `@ast-grep/lang-*` packages: after a grammar bump, run `bun run packs:sync` and commit the result; `bun run packs:check` (in `tools:check`) fails when the catalog drifts.

`bun run tests:timing:check` enforces the unit boundary through aliases, generated child scripts, and transitive fixture imports. It runs within lint and coverage qualification. Fixed dates remain valid. Keep unavoidable process, network, worker termination, and operating-system contracts under `tests/integration/`, with native helpers under `tests/integration/support/`. Unit tests must not import these helpers. Use readiness events instead of polling; clear watchdogs and terminate owned resources. Runner safety timeouts bound failures and must not become behavioral timing assertions.

Platform test shards use longest-first allocation from measured durations in `scripts/testing/test-durations.json`. Assignment is deterministic, covers every discovered test exactly once, and runs each shard serially. Refresh measurements after material suite changes. Run `AST_MCP_SKIP_PACKAGE_SMOKE=1 bun run test --reporter=junit --reporter-outfile=/tmp/ast-mcp-test-results.xml`, then generate proposed weights with `bun scripts/testing/test-durations.ts /tmp/ast-mcp-test-results.xml`. The converter rejects failed, incomplete, or mismatched reports. Review its output before updating the checked-in snapshot. CI retains timing reports for each platform and shard. Keep Linux per-file coverage qualification and all native and packed-consumer platform checks intact.

Keep boundary contracts executable. Use explicit phase handshakes or injected clocks for cancellation and deadline tests. Fixed delays before configuration or preflight cannot prove the lock-wait phase. Freeze configuration identity inputs for cached reloads and test ambient environment and caller mutation. Treat filesystem events as hints and compare fingerprints before invalidation. Track directory selection identity separately from configuration content; ordinary child operations must preserve workspace generations and grants. Test Windows and POSIX path spellings on every host, preserve user-owned configuration through install-update-uninstall cycles, and validate remote diagnostic payloads before reusing them. Capture external service state before mutation and validate original dependencies before every recovery command. Run independent recovery despite unrelated file conflicts. Keep optional diagnostics separate from required protocol success. Preserve observed approval outcomes and propagate unrelated failures. Prefer shared parsers and ownership helpers over duplicated conditionals; add regression matrices when a source-pattern lint cannot establish behavior safely.

Before opening a pull request, run:

```bash
mise exec -- hk install --mise
mise exec -- hk check --from-ref origin/main
bun run build
bun run --cwd website lint
bun run --cwd website test
BASE_PATH=/ast-mcp/ bun run --cwd website build
bun run --cwd website test:browser
bun pm pack --dry-run
```

`hk` is pinned in `mise.toml` and owns hooks and lint/check steps (format, typecheck, tests, Vale prose, fallow, skill checks). Pre-commit and PR checks run on changed files (`bun test --changed=<base>` and `fallow audit --changed-since=<base>` use the same base ref). Main/release runs the full suite.

The repository's `bun run format` command runs `bun fmt`; `bun run format:check` runs `bun fmt --check`. Use `bun check --no-script` to invoke Bun's native checker without the repository's aggregate `check` script. Run `bun lint --no-script` for native JavaScript and TypeScript lint checks. The `hk` lint step uses the files selected by the hook, including website sources. The website lint script checks formatting, types, and native lint.

Keep external GitHub Actions on `@vN` tags; full-SHA pins and NVIDIA's documented `@stable` SkillEvaluator entry points are the reviewed exceptions. Before merging an Action security update, verify that its major tag includes the fix.

### Optional live host smoke checks

Live model-host checks are disabled by default. `bun run smoke:hosts` does not spawn Codex, Claude, Copilot, or any other host unless an environment variable named `AST_MCP_HOST_SMOKE_<NAME>` is present. These checks are deliberately separate from `hk check`, CI, and release workflows.

The variable value is a JSON object with a shell-free `command` argument array, optional `expect` marker or marker array, and optional `timeoutMs`. The suffix is arbitrary, so every host uses the same opt-in contract without ast-mcp assuming a particular CLI is installed or authenticated. Independent enabled checks run concurrently.

```bash
AST_MCP_HOST_SMOKE_MY_HOST='{"command":["my-host","--non-interactive","run an ast-mcp config_status smoke check"],"expect":["config_status","generation"]}' bun run smoke:hosts
```

The default timeout is 60 seconds. Set `AST_MCP_HOST_SMOKE_TIMEOUT_MS` to change it for every enabled check, or use `timeoutMs` in one host definition. A configured host failure fails this optional command, while an unconfigured host is always skipped.

### Native Windows proof

Use a local Windows VM when one is available. If storage prevents that, create one temporary, isolated Windows debug workflow and connect to its runner before changing Windows code. The key-only OpenSSH and Bore workflow used for PR #18 is recorded at commit `f39a5d1` (`.github/workflows/windows-debug.yml`). Restrict it to the intended PR and actor. Fetch only that actor's registered GitHub SSH keys, disable password authentication, validate `sshd_config`, and restart `sshd` before exposing port 2222. Verify the pinned Bore ZIP SHA-256 before starting the tunnel. Delete the temporary workflow after native proof; do not make shell access a release gate.

Windows Actions runners can expose the profile through an 8.3 alias. The caller's path spelling must remain native for config values. Resolve aliases separately when checking authorization, containment, and locks. Use this command prompt recipe in the PR checkout with Bun 1.5.0 and dependencies installed:

```cmd
set "PATH=%USERPROFILE%\.bun\bin;%PATH%"
for %I in ("%USERPROFILE%") do @set "TEMP=%~sI\AppData\Local\Temp"
set "TMP=%TEMP%"
bun --version
set AST_MCP_SKIP_PACKAGE_SMOKE=1
bun test --max-concurrency=1 --timeout=30000 tests/config/index.test.ts tests/cli/config.test.ts tests/runtime/git-worktrees.test.ts tests/intelligence/workspace/concurrency.test.ts
bun scripts/testing/test-shard.ts --shard 0 --shards 3
bun scripts/testing/test-shard.ts --shard 1 --shards 3
bun scripts/testing/test-shard.ts --shard 2 --shards 3
bun test --dots --max-concurrency=1 --timeout=30000
bun run intelligence:qualify
bun test tests/integration/mcp.test.ts --test-name-pattern "calls native code intelligence through the server"
```

An SSH service may not inherit Bun's Actions PATH. The recipe resolves Bun from `%USERPROFILE%` and checks its version. Run tests without `--bail` during diagnosis so every failure appears. The multi-call native MCP test has a 30-second budget because a healthy Windows run can approach Bun's default five seconds. Use `git fetch` and an isolated worktree to test a pushed fix on the same runner. Use SSH keepalives for long suites. If SSH disconnects, inspect `tasklist` for an orphaned Bun suite and stop only its exact PID before restarting. Run one Windows suite at a time. Cancel automatically triggered package CI runs during diagnosis. Remove the debug workflow and run required Actions checks once after native proof. If Actions still disagree, return to a native reproducer before patching.

## Pull requests

- Keep changes focused and explain the user-visible or boundary-level behavior.
- Add regression coverage for changed security, path, transport, patch, installer, or lifecycle behavior.
- Update canonical MCP skill resources, evaluation fixtures, and documentation when a public contract changes.
- Use Conventional Commits for commit messages. Changesets determines the release version.
- Run `bun run changeset` and add a new file for the root package. Use one user-facing summary paragraph and an optional `## Details` section. Update the relevant user guide.
- Run `bun run changeset --empty` for changes without release impact. Existing, renamed, or deleted changesets do not satisfy the requirement.
- The commit hook checks staged changeset structure. The push hook and PR CI require a new changeset against the merge base. Only the bot-created release PR can qualify through a trusted exact-head CI dispatch instead.
- Do not commit generated `dist/`, `website/.output/`, or dependency directories.

## CI runner capacity recovery

CI acceptance reports the expected and actual gate result, affected matrix jobs, failed steps, runner assignment, and GitHub annotations. Missing diagnostic metadata cannot turn a failed gate into success.

The capacity recovery workflow runs trusted default-branch code after CI completes. It retries failed jobs only when GitHub confirms hosted runner assignment failed and no independent job failed. It permits three retries after the initial attempt; manual attempts also consume this budget. Test failures and ordinary cancellations require investigation. Each recovery decision appears in the recovery workflow summary. The workflow becomes active after it reaches the default branch.

To merge without starting release automation, include `[skip release]` in the resulting main commit message. This marker suppresses the release job while preserving all CI qualification. Explicit release recovery dispatches remain available.

## Releases

Releases are automated from `main`. A release-please Manifest plugin (`scripts/release/create-release-pr.ts`) generates the release pull request from the latest `main` when release automation runs on a push to `main`, stamping the authored changelog and documentation with the proposed version, creating the versioned release-notes page, and resetting the draft to a skeleton during generation. Because stamps live in the generated commit instead of follow-up commits on the candidate branch, later merges to `main` never conflict with the candidate. The dispatch job then validates the exact PR head and dispatches CI for it. Invalid inputs and formatting failures stop dispatch. If the branch moves after the dispatch job reads the head, CI rejects the mismatched `expected_sha` instead of testing the wrong commit.

Merging the release pull request builds the main npm tarball and six native tarballs. The workflow qualifies those artifacts on the supported targets and verifies their checksums. It publishes the platform packages before the main npm package and uses the versioned MDX page to generate GitHub release notes. See [CI and first npm publication](docs/ci.md#first-npm-publication-of-the-platform-packages) for the bootstrap and recovery procedure.
