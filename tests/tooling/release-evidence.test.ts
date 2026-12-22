import { expect, test } from "bun:test";

import platforms from "../../bin/npm-platforms.json";
import type { Api } from "../../scripts/release/canary-state.ts";
import { releaseContext } from "../../scripts/release/context.ts";
import {
  type Evidence,
  evidenceDigest,
  readEvidence,
  recordEvidence,
} from "../../scripts/release/evidence.ts";

const repository = "owner/repo";
const source = "a".repeat(40);
const workflowSha = "b".repeat(40);
const head = "c".repeat(40);
const history = [workflowSha, source];
const name = "@mwillbanks/ast-mcp";
const canary = releaseContext(
  "canary",
  source,
  head,
  "0.0.0-canary-g" + source,
);
const stable = releaseContext("stable", source, head, "1.2.3");

function fixture(context = canary) {
  const receipt: Evidence = {
    schema: "ast-mcp.release-evidence.v1",
    repository,
    runId: "123",
    workflowSha,
    context,
    packages: Object.fromEntries(
      [
        name,
        ...Object.keys(platforms).map((target) => name + "-" + target),
      ].map((key) => [
        key,
        "sha512-" + new Bun.CryptoHasher("sha512").update(key).digest("base64"),
      ]),
    ),
    benchmarkSha256: "f".repeat(64),
  };
  const run = {
    id: 123,
    head_sha: workflowSha,
    head_branch: "main",
    path: ".github/workflows/ci.yml",
    event: "workflow_dispatch",
    repository: { full_name: repository },
    head_repository: { full_name: repository },
  };
  const job = {
    head_sha: workflowSha,
    conclusion: "success",
    name: "Release / Verified " + evidenceDigest(receipt),
  };
  const jobs = [job];
  const branch = "refs/heads/automation/release-evidence";
  const writes: unknown[] = [];
  const state = {
    exists: false,
    stored: undefined as Evidence | undefined,
    truncated: false,
  };
  const api: Api = async (path, method, body) => {
    if (method) {
      writes.push({ path, method, body });
      if (path === "git/trees")
        state.stored = JSON.parse(
          (body as { tree: { content: string }[] }).tree[0]!.content,
        );
      if (path.startsWith("git/refs")) state.exists = true;
      return { sha: head };
    }
    switch (path) {
      case "actions/runs/124":
        return { ...run, id: 124 };
      case "actions/runs/124/jobs?filter=all&per_page=100&page=1":
        return { jobs: jobs.slice(1) };
      case "actions/runs/123":
        return run;
      case "actions/runs/123/jobs?filter=all&per_page=100&page=1":
        return { jobs: Array(100).fill({ ...job, name: "other" }) };
      case "actions/runs/123/jobs?filter=all&per_page=100&page=2":
        return { jobs: [job] };
      case "git/matching-refs/heads/automation/release-evidence":
        return state.exists ? [{ ref: branch, object: { sha: head } }] : [];
      case "git/commits/" + head:
        return { tree: { sha: head } };
      case "git/trees/" + head + "?recursive=1":
        return {
          truncated: state.truncated,
          tree: state.stored
            ? [{ path: context.channel + "/" + source + ".json", sha: head }]
            : [],
        };
      case "git/blobs/" + head:
        return {
          content: Buffer.from(JSON.stringify(state.stored)).toString("base64"),
        };
      default:
        throw new Error(path);
    }
  };
  return {
    state,
    job,
    jobs,
    run,
    receipt,
    writes,
    record: () => recordEvidence(api, repository, context, receipt, history),
    read: (commits = history) =>
      readEvidence(api, repository, context, commits),
  };
}

test("creates or fast-forwards the isolated evidence branch and preserves a verified receipt on retry", async () => {
  for (const context of [stable, canary]) {
    const f = fixture(context);
    f.state.exists = context === stable;
    await expect(f.read()).rejects.toThrow("Missing release evidence");
    await f.record();
    expect(f.writes.at(-1)).toMatchObject(
      context === stable
        ? { method: "PATCH", body: { force: false, sha: head } }
        : {
            method: "POST",
            body: { ref: "refs/heads/automation/release-evidence", sha: head },
          },
    );
    expect(await f.read()).toEqual({
      receipt: f.receipt,
      url:
        "https://github.com/" +
        repository +
        "/blob/" +
        head +
        "/" +
        context.channel +
        "/" +
        source +
        ".json",
    });
    await f.record();
    expect(f.writes).toHaveLength(3);
    f.state.truncated = true;
    await expect(f.record()).rejects.toThrow("Incomplete");
  }
});

test("rejects forged workflow runs, incomplete verification and untrusted history", async () => {
  for (const override of [
    { id: 1 },
    { path: ".github/workflows/other.yml" },
    { head_branch: "other" },
    { event: "pull_request" },
    { head_repository: { full_name: "other/repo" } },
    { repository: { full_name: "other/repo" } },
    { head_sha: source },
  ]) {
    const f = fixture();
    Object.assign(f.run, override);
    await expect(f.record()).rejects.toThrow("Untrusted");
    expect(f.writes).toHaveLength(0);
  }
  const f = fixture();
  await f.record();
  await expect(f.read([source])).rejects.toThrow("history");
  await expect(f.read([source, workflowSha])).rejects.toThrow("history");
  f.job.conclusion = "failure";
  await expect(f.read()).rejects.toThrow("verified release job");
});

test("rejects tampering with stored identity, benchmark or package digests", async () => {
  for (const patch of [
    { schema: "other" },
    { repository: "another/repo" },
    { runId: "../1" },
    { context: stable },
    { context: { ...canary, sourceTree: source } },
    { context: { ...canary, version: stable.version } },
    { context: { ...canary, sourceSha: head } },
    { packages: {} },
    { benchmarkSha256: "e".repeat(64) },
  ]) {
    const f = fixture();
    await f.record();
    Object.assign(f.state.stored!, patch);
    await expect(f.read()).rejects.toThrow(/mismatch|verified release job/u);
  }
  const f = fixture();
  await f.record();
  f.state.stored!.packages[name] = Object.values(f.receipt.packages)[1]!;
  await expect(f.read()).rejects.toThrow("verified release job");
});

test("rejects conflicting independently verified benchmark and package evidence", async () => {
  for (const conflict of ["benchmark", "packages"]) {
    const f = fixture();
    await f.record();
    if (conflict === "benchmark") f.receipt.benchmarkSha256 = "e".repeat(64);
    else f.receipt.packages[name] = Object.values(f.receipt.packages)[1]!;
    f.receipt.runId = "124";
    f.jobs.push({
      ...f.job,
      name: "Release / Verified " + evidenceDigest(f.receipt),
    });
    await expect(f.record()).rejects.toThrow("Conflicting published");
    expect(f.writes).toHaveLength(3);
  }
});
