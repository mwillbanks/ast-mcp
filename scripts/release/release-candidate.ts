import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { equivalentLibraries, qualifiedReport } from "./benchmark-reuse.ts";
import { api } from "./canary-controller.ts";
import {
  candidateCommand,
  type CandidateIo,
  previousStable,
  type CandidateRelease,
} from "./candidate-policy.ts";
import {
  parseReleaseContext,
  releaseContext,
  type ReleaseContext,
} from "./context.ts";
import { evidenceHistory, readEvidence } from "./evidence.ts";
import { canaryVersion } from "./identity.ts";
import { packageName } from "./npm-publication.ts";

const io: CandidateIo = {
  executable: process.execPath,
  env: process.env,
  file: Bun.file,
  append: appendFile,
  writeFile,
  withTemporaryDirectory: async (run) => {
    const directory = await mkdtemp(path.join(tmpdir(), "ast-mcp-benchmark-"));
    try {
      await run(directory);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  upload: async (url, filename) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (process.env.GH_TOKEN ?? ""),
        "Content-Type": "application/octet-stream",
        "X-GitHub-Api-Version": "2026-03-10",
      },
      body: Bun.file(filename),
      signal: AbortSignal.timeout(120_000),
    });
    return {
      ok: response.ok,
      status: response.status,
      body: await response.text(),
    };
  },
  write: (content) => {
    process.stdout.write(content);
  },
  run: async (args, options = {}) => {
    const child = Bun.spawn(args, {
      cwd: options.cwd,
      stdin:
        options.input === undefined ? "ignore" : Buffer.from(options.input),
      stdout: options.outputFile ? Bun.file(options.outputFile) : "pipe",
      stderr: options.inheritStderr ? "inherit" : "pipe",
      timeout: options.timeoutMs ?? 120_000,
    });
    const [code, output, error] = await Promise.all([
      child.exited,
      child.stdout instanceof ReadableStream
        ? new Response(child.stdout).text()
        : "",
      child.stderr instanceof ReadableStream
        ? new Response(child.stderr).text()
        : "",
    ]);
    return { code, output, error };
  },
};

async function reuseBenchmarks(
  context: ReleaseContext,
  packages: string,
  directory: string,
  temp: string,
) {
  const history = await evidenceHistory(process.cwd());
  const index = history.indexOf(context.sourceSha);
  if (
    index < 0 ||
    (await Bun.$`git rev-parse HEAD`.text()).trim() !== context.sourceSha
  )
    throw new Error("Benchmark checkout mismatch");
  const files =
    await Bun.$`git ls-tree --name-only origin/automation/release-evidence:canary`
      .quiet()
      .nothrow();
  if (files.exitCode) return false;
  const receipts = new Set(files.text().split("\n"));
  const sha = history
    .slice(index + 1)
    .find((commit) => receipts.has(commit + ".json"));
  if (!sha) return false;
  const source = releaseContext(
    "canary",
    sha,
    (await Bun.$`git rev-parse ${sha + "^{tree}"}`.text()).trim(),
    canaryVersion(sha),
  );
  const { receipt } = await readEvidence(
    api,
    process.env.GITHUB_REPOSITORY!,
    source,
    history,
  );
  // Historical builds use the controller's harness, not the archived harness.
  if (
    (
      await Bun.$`git diff --quiet ${receipt.workflowSha} ${process.env.GITHUB_SHA!} -- scripts/benchmark scripts/release/release-benchmarks.ts scripts/release/candidate-policy.ts`.nothrow()
    ).exitCode ||
    (
      await Bun.$`git diff --quiet ${sha} HEAD -- src bin scripts/build bun.lock bunfig.toml tsconfig.json`.nothrow()
    ).exitCode
  )
    return false;
  const pages =
    (await Bun.$`gh api --paginate --slurp ${"repos/" + process.env.GITHUB_REPOSITORY + "/releases?per_page=100"}`
      .quiet()
      .json()) as CandidateRelease[][];
  const target = { sha: context.sourceSha, tag: "ast-mcp-v" + context.version };
  const previous = previousStable(
    pages.flat(),
    context.channel === "stable" ? target.tag : undefined,
  );
  const baseline = { tag: previous.tag_name, sha: previous.target_commitish };
  if (
    (
      await Bun.$`git rev-parse ${"refs/tags/" + baseline.tag + "^{commit}"}`.text()
    ).trim() !== baseline.sha
  )
    throw new Error("Previous release target and tag differ");
  const download =
    await Bun.$`gh run download ${receipt.runId} -n canary-release-benchmark-evidence -n canary-release-candidate -D ${temp}`
      .quiet()
      .nothrow();
  if (download.exitCode) return false;
  const file = Bun.file(
    path.join(
      temp,
      "canary-release-benchmark-evidence/release-benchmarks.json",
    ),
  );
  const archive = path.join(temp, "canary-release-candidate/ast-mcp.tgz");
  if (!(await file.exists()) || !(await Bun.file(archive).exists()))
    return false;
  const report = qualifiedReport(
    await file.bytes(),
    receipt.benchmarkSha256,
    { sha, tag: "ast-mcp-v" + source.version },
    baseline,
    target,
  );
  if (!report) return false;
  if (
    !(await equivalentLibraries(
      archive,
      receipt.packages[packageName]!,
      source,
      path.join(packages, "ast-mcp.tgz"),
      context,
      temp,
    ))
  )
    return false;
  await Bun.write(
    path.join(directory, "release-benchmarks.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(
    "Reused verified library measurements from",
    report.measuredRelease.sha,
  );
  return true;
}

const args = Bun.argv.slice(2);
let reused = false;
if (
  args[0] === "benchmark" &&
  args.length === 3 &&
  process.env.GITHUB_ACTIONS === "true"
) {
  await io.withTemporaryDirectory(async (temp) => {
    reused = await reuseBenchmarks(
      parseReleaseContext(process.env.RELEASE_CONTEXT ?? ""),
      args[1]!,
      args[2]!,
      temp,
    );
  });
}
if (!reused) await candidateCommand(args, io);
