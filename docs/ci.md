# CI scope and final qualification

Pull requests select validation from the exact checked-out head and bounded, read-only GitHub Actions history.
Package PRs run static checks, a library build, and Linux tests. The test job owns coverage; static checks do not repeat it.
Changes to the packed consumer or shared protocol tests also exercise the Windows npm installation.
Merge queues run the library build against the merge group commit. Ordinary PRs and merge groups never compile the standalone matrix.
Main runs Linux coverage once. Release automation reuses accepted static and coverage checks only for that exact commit.
Historical candidates and commits without accepted package checks run the complete gate before packaging.

Use an explicit `expected_sha` dispatch on a matching branch or tag for a cross-platform diagnostic matrix.
The Changesets bot validates its generated branch using the library path instead.
Documentation-only changes can skip package jobs when the selector proves the scope.
Missing history falls back to complete Linux coverage, not a platform matrix.

Selected paths travel through JSON environment values and validated argument arrays.
They are never interpolated into shell commands.
Partial Linux runs do not report full coverage.

Full acceptance checks required flags and exact supported platform, consumer, and native matrix sets within the workflow.
A failed or missing gate writes a failure summary and cannot report completed qualification.
Review workflow and selector changes before trusting their results.
The full summary assumes that reviewed workflow definition; a PR can edit both its selector and acceptance workflow.
This workflow does not provide an independent governance boundary against changes to that definition.
PR validation tokens remain read-only; validation does not use privileged `pull_request_target` execution.

## Release benchmark gate

Both channels qualify the packed library on Ubuntu x64. Native release builds run in parallel with benchmarks.
Each target gets an executable smoke test and installer checks, not another full qualification.
Publication waits for all required checks. The trusted main harness verifies archive checksums and runs both libraries under the same Bun runtime, including historical recovery.

The first hosted run creates the baseline. Later jobs rerun the preceding stable release on the same runner. Five interleaved rounds measure two samples per client for read, guarded-write, and indexed workflows. Each round uses one, four, and sixteen clients across shared and mixed checkouts.

A regression must exceed both 15% and the absolute floor for its metric. The floors are 25 ms for connection or workflow p95, 16 MiB for peak summed process-tree RSS, and one workflow per second for throughput. Invalid measurements or retained processes also block publication. The Actions summary records failed comparisons. Each published release stores its report in `release-benchmarks.json`, which supplies the tables and charts for both release pages.

## Release operations

Configure npm trusted publishing on the root and six platform packages for `mwillbanks/ast-mcp`, caller workflow `ci.yml`. Both channels use the same OIDC publisher in `release.yml`. Do not add npm tokens or personal access tokens.

Enable **Allow GitHub Actions to create and approve pull requests** in repository Actions settings. Keep PR review requirements. Allow the workflow token to dispatch Actions, update PRs, create releases and write the automation refs. Permit leased updates on `chore/changesets-release`. Protect `main` and restrict the three `automation/` branches below to trusted automation.

Every accepted main push runs canary qualification. The reconciler scans first-parent gaps on pushes and twice hourly, including skipped workflow events. It tracks accepted requests on `automation/canary-cursor`, not successful publication. Failed requests need operator recovery. The publisher reserves `automation/canary-watermark` before submission. Older builds use a SHA-specific tag rather than rolling back `canary`.

Both channels verify the six platform packages before the root. Only a verified release PR merge can advance `latest`. Stable rebuilds from the approved merge, verifies registry consumers and then attaches archives, checksums and benchmark evidence to the GitHub release. Publication dispatches the documentation refresh.

### Evidence and recovery

- Check `automation/release-evidence` at `<channel>/<sourceSha>.json`. Retain that branch and the corresponding Actions runs and jobs. Receipts bind source, workflow, seven package integrities and the benchmark digest to a successful verification job. Publication reserves a pending receipt before the verification job completes. Only its successful digest-bearing job authorizes reuse. Delayed retries check the current first-parent history of `origin/main` without changing the controller checkout.
- Retain the release PR head commit and its **Attribution** job on `main`. The commit stores the original GitHub attribution. Verification checks its digest against the successful job at the qualified base before replaying it. Missing proof blocks recovery.
- A rerun or fresh dispatch checks the exact channel and source before qualification. A verified receipt skips rebuilding, measurement and npm publication. Canary evidence never replaces the stable rebuild. Stable release jobs download the original run’s artifacts and verify the benchmark digest, package integrities and standalone matrix digest before using them. Missing artifacts or conflicting proof block recovery.
- For interrupted publication or a pending receipt without job proof, select **Re-run failed jobs** on the original CI run. Reuse its exact artifacts. Intermediate native builds expire after one day, assembled packages after seven days and benchmark artifacts after 30 days. Do not overwrite registry versions, retarget drafts or substitute a new measurement for a recorded digest.
- To qualify and publish the current tip, dispatch **CI** on `main` with all inputs blank. For validation only, set `expected_sha` to the selected commit.
- To check for missed requests now, dispatch **Reconcile main canaries** on `main`. It does not retry failed requests.
- For a missing run, dispatch **CI** on `main`. Set only `canary_sha` to the full first-parent commit ID, or only `stable_sha` to the original approved release merge ID. Do not use the current tip as a substitute. Historical dispatches must pass the same proof checks. Investigate missing evidence or conflicting bytes before proceeding.
- For a failed documentation refresh after publication, rerun the failed documentation job. Historical macOS backfills remain separate from hosted measurements.

## Lean release qualification

Run `bun run lean:measure` from a checkout with full Git history. The gate compares
five cold runs per side on the same machine, alternating which side starts.
The control uses the source revision that produced the checked-in baseline,
with the candidate's Bun runtime and dependencies. Compare each task with twice its control time in the same round.
A task fails if the candidate exceeds that limit in three or more rounds. Every sample must satisfy fixture assertions, call
limits and the checked-in 1.2× output budget.

Historical recovery runs the candidate's full coverage suite and other hk
checks. It uses the main event's lean harness against the candidate's source
before binding a version or packaging.
