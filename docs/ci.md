# CI scope and final qualification

Pull requests select validation from the exact checked-out head and bounded, read-only GitHub Actions history.
Every package update runs static checks and builds its own package archive. No previous artifacts or local state supply validation results.
Documentation/website-only updates skip package jobs when complete bounded history proves no unresolved package attempt.
Missing history proof falls back to package qualification. Main documentation-only pushes use their exact before/head diff.

| Update after a proven full attempt            | Scheduled package jobs |
| --------------------------------------------- | ---------------------: |
| Changed test files, no unresolved failures    |                      6 |
| Ordinary TypeScript source changes            |                     10 |
| Test changes with an unresolved Windows shard |                      8 |
| Full qualification                            |                     25 |

Counts include change detection, static checks, Linux tests, platform tests, and acceptance.
Website validation adds one job when affected or unresolved. Release jobs are excluded.
The previous package matrix scheduled 24 jobs without the new acceptance job.
These are deterministic scheduling comparisons, not measured billable cost savings.

Test-only updates run the selected files on Linux, macOS, and Windows.
Ordinary source updates run complete Linux coverage and all six platform shards.
Packaging, native dependencies, configuration, workflow, selector, sharder, shared test helpers, and unknown paths require full qualification.
Full qualification includes all twelve consumer combinations and three native jobs.
Consumer and native failures rerun their specific supported combinations during later selected updates.

A full attempt can anchor history even when one scope failed.
Missing, cancelled, timed-out, unfinished, or skipped required scopes remain unresolved.
A targeted test pass cannot clear a full shard or Linux coverage failure.
A failure clears only when every requested checkpoint gate succeeds with identical selector, sharder, and workflow fingerprints.
An isolated job success in a failed or cancelled run cannot clear a failure; its source fix could later be reverted.
Website skips never clear a website failure.

Successful selected checkpoints advance only when every requested gate completed under the same configuration.
The next update then selects new changes plus unresolved scopes.
When checkpoint proof is unavailable, the selector keeps the cumulative diff from the full anchor.
Missing history, rebases, changed bases, ambiguous metadata, and inspection limits fall back to full qualification.

The selector inspects at most thirty recent workflow summaries and ten matching job lists.
It requires exact repository, head repository, branch, PR, base, ancestor, and configuration provenance.
Modern acceptance names encode the PR number, immutable base SHA, selection mode, and website scope.
This supports GitHub responses whose `pull_requests` association array is empty.
Legacy empty associations cannot establish provenance.
The token has read-only contents, pull request, and Actions permissions.

Selected runs explicitly leave full final acceptance pending.
Freeze the head, then run full exact-head qualification once before merge or release.
If that head already passed a full PR run, use that result instead of manually dispatching a duplicate.
Otherwise dispatch CI from a same-repository branch or tag that points exactly to the frozen commit, with matching `expected_sha`.
A fork-only head requires a reviewed same-repository ref before dispatch.
Main package pushes, explicit dispatches, and release qualification retain the full matrix.
The Changesets bot dispatches validation for the exact generated release PR head.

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

Both channels qualify packages and standalone executables from the exact source commit. A dedicated Ubuntu 24.04 x64 job benchmarks the qualified Linux binary before GitHub and npm publication.

The trusted main benchmark harness measures the exact candidate archives even during historical recovery. It identifies each broker with its own embedded Bun version. Strict working reads reuse the original working selection to verify automatic refresh without scheduling a second refresh.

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
with the candidate's Bun runtime and dependencies. Each task must stay within
twice the control median. Every sample must satisfy fixture assertions, call
limits and the checked-in 1.2× output budget.

Historical recovery runs the candidate's full coverage suite and other hk
checks. It uses the main event's lean harness against the candidate's source
before binding a version or packaging.
