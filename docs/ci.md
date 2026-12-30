# CI scope and final qualification

Pull requests run `hk run ci --from-ref` against the PR base commit. Bun selects affected tests with `--changed`, and Fallow uses the same base for its audit.
Merge queues check the merge group against its base and build the library. Neither path compiles the standalone matrix.
GitHub Actions reports each job result directly. Inspect failed steps and annotations in that job.

Main runs the full Linux suite with per-file coverage through `hk`. Release automation reuses the results only for that exact commit.
Historical candidates still require full qualification before packaging.

For cross-platform diagnostics, dispatch CI with `expected_sha` on a matching branch or tag.
Bun partitions platform tests with `--shard` and the measured weights in `scripts/testing/test-durations.json`.
The Changesets bot validates its generated branch without the diagnostic matrix.
PR validation tokens remain read-only.

## Isolated reliability checks

Run `bun run test tests/integration/http-reliability.test.ts tests/integration/http-signals.test.ts tests/integration/cli-http-startup.test.ts`.
The suite starts disposable servers, not the installed service. The test parent samples memory and owns cleanup.
A suspended HTTP child must retire on POSIX. Healthy HTTP and stdio calls must finish without automatic retries.
See [reliability experiments](performance-benchmarks.md#isolated-reliability-experiments) for controls and attribution limits.

The packed consumer workflow runs the installed library with Bun and npm on macOS ARM64, Linux ARM64 and x64, and Windows x64.
It exercises stdio and both HTTP protocols. A local bundle run cannot establish a result for another platform.
Canary reconciliation checks publication records. It does not run a reliability test or measure uptime.

## Release benchmark gate

Both channels qualify the packed library on Ubuntu x64. Native release builds run in parallel with benchmarks.

Before measuring, the workflow checks the nearest earlier canary with a verified receipt. It authenticates the report and archive, checks the baseline, Bun version, benchmark policy and build inputs, then compares the packed runtime and dependencies. The comparison ignores release identifiers and the generated source map. Matching builds retain the original measurements and runner. Missing artifacts or changed inputs require fresh measurements. Invalid evidence blocks publication.
Each target gets an executable smoke test and installer checks, not another full qualification.
Publication waits for all required checks. The trusted main harness verifies archive checksums and runs both libraries under the same Bun runtime, including historical recovery.

The first hosted run creates the baseline. Later jobs rerun the preceding stable release on the same runner. Five interleaved rounds measure two samples per client for read, guarded-write, and indexed workflows. Each round uses one, four, and sixteen clients across shared and mixed checkouts.

Tables show medians. The gate compares each candidate sample with its control from the same round. At least three of five paired rounds must exceed both 15% and the absolute floor for the same metric to fail. The floors are 25 ms for connection or workflow p95, 16 MiB for peak summed process-tree RSS, and one workflow per second for throughput. Invalid measurements or retained processes also block publication. The Actions summary records failed comparisons. Each published release stores its report in `release-benchmarks.json`, which supplies the tables and charts for both release pages.

## Release operations

Configure npm trusted publishing on the root and six platform packages for `mwillbanks/ast-mcp`, caller workflow `ci.yml`. Both channels use the same OIDC publisher in `release.yml`. Do not add npm tokens or personal access tokens.

Enable **Allow GitHub Actions to create and approve pull requests** in repository Actions settings. Keep PR review requirements. Allow the workflow token to dispatch Actions, update PRs, create releases and write the automation refs. Permit leased updates on `chore/changesets-release`. Protect `main` and restrict the three `automation/` branches below to trusted automation.

Every accepted main push runs canary qualification. The reconciler scans first-parent gaps on pushes and twice hourly, including skipped workflow events. It tracks accepted requests on `automation/canary-cursor`, not successful publication. Failed requests need operator recovery. The publisher reserves `automation/canary-watermark` before submission. Older builds use a SHA-specific tag rather than rolling back `canary`.

Both channels submit missing platform packages in parallel. They verify all six before publishing the root. Configure the GitHub environment `npm-registry-visibility` with an 18-minute wait timer. It delays the root job and final registry check without holding a runner. Missing versions, incorrect tags or digest mismatches block the receipt. Installer smoke tests use the candidate archives before publication. Only a verified release PR merge can advance `latest`. The stable workflow rebuilds from the approved merge, verifies registry integrity and tags, and attaches archives, checksums and benchmark evidence to the GitHub release. Publication dispatches the documentation refresh.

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
