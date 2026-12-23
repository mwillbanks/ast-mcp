import platforms from "../../bin/npm-platforms.json";
import { type Api, mainHistory } from "./canary-state.ts";
import type { ReleaseContext } from "./context.ts";
import { isReleaseSource } from "./identity.ts";
import { packageName } from "./npm-publication.ts";

const branch = "automation/release-evidence";
const ref = "refs/heads/" + branch;
const names = [
  packageName,
  ...Object.keys(platforms).map((target) => packageName + "-" + target),
];

export type Evidence = {
  schema: "ast-mcp.release-evidence.v1";
  repository: string;
  runId: string;
  workflowSha: string;
  context: ReleaseContext;
  packages: Record<string, string>;
  benchmarkSha256: string;
  standaloneSha256?: string;
};

// A delayed rerun may use a receipt issued after its pinned controller commit.
// Full-depth checkout fetches the current main ref without changing HEAD.
export function evidenceHistory(root: string) {
  return mainHistory(root, "refs/remotes/origin/main");
}

export function evidenceDigest(receipt: Evidence) {
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify(receipt))
    .digest("hex");
}

function validate(
  receipt: Evidence,
  repository: string,
  context: ReleaseContext,
) {
  if (
    receipt.schema !== "ast-mcp.release-evidence.v1" ||
    receipt.repository !== repository ||
    typeof receipt.runId !== "string" ||
    !/^[1-9]\d*$/u.test(receipt.runId) ||
    !isReleaseSource(receipt.workflowSha) ||
    JSON.stringify(receipt.context) !== JSON.stringify(context) ||
    !/^[a-f0-9]{64}$/u.test(receipt.benchmarkSha256) ||
    (context.channel === "stable" &&
      !/^[a-f0-9]{64}$/u.test(receipt.standaloneSha256 ?? "")) ||
    Object.keys(receipt.packages).length !== 7 ||
    !names.every((name) =>
      /^sha512-[A-Za-z0-9+/]{86}==$/u.test(receipt.packages[name]!),
    )
  )
    throw new Error("Release evidence mismatch");
}

// Branch writes are not proof. Only the trusted workflow can complete the
// digest-bearing job after every registry consumer has passed. Search all
// attempts because a downstream failure may be retried without publishing.
function validateHistory(receipt: Evidence, history: readonly string[]) {
  const workflow = history.indexOf(receipt.workflowSha);
  if (workflow < 0 || history.indexOf(receipt.context.sourceSha) < workflow)
    throw new Error("Release evidence outside trusted main history");
}

async function authenticate(
  api: Api,
  receipt: Evidence,
  history: readonly string[],
) {
  validateHistory(receipt, history);
  await authenticateJob(
    api,
    receipt,
    history,
    "Verified " + evidenceDigest(receipt),
  );
}

type Workflow = Pick<Evidence, "repository" | "runId" | "workflowSha">;
async function authenticateRun(
  api: Api,
  receipt: Workflow,
  history: readonly string[],
) {
  if (
    !history.includes(receipt.workflowSha) ||
    !isReleaseSource(receipt.workflowSha) ||
    typeof receipt.runId !== "string" ||
    !/^[1-9]\d*$/u.test(receipt.runId)
  )
    throw new Error("Untrusted release workflow");
  const path = "actions/runs/" + receipt.runId;
  const run = (await api(path)) as {
    id: number;
    path: string;
    head_branch: string;
    head_sha: string;
    event: string;
    repository: { full_name: string };
    head_repository: { full_name: string };
  };
  if (
    String(run.id) !== receipt.runId ||
    run.path !== ".github/workflows/ci.yml" ||
    run.head_branch !== "main" ||
    run.head_sha !== receipt.workflowSha ||
    run.repository.full_name !== receipt.repository ||
    run.head_repository.full_name !== receipt.repository ||
    !["push", "workflow_dispatch"].includes(run.event)
  )
    throw new Error("Untrusted release workflow");
  return path;
}

export async function authenticateJob(
  api: Api,
  receipt: Workflow,
  history: readonly string[],
  name: string,
) {
  const path = await authenticateRun(api, receipt, history);
  for (let page = 1; ; page++) {
    const { jobs } = (await api(
      path + "/jobs?filter=all&per_page=100&page=" + page,
    )) as {
      jobs: { name: string; conclusion: string; head_sha: string }[];
    };
    if (
      jobs.some(
        (job) =>
          job.head_sha === receipt.workflowSha &&
          job.conclusion === "success" &&
          job.name.split(" / ").at(-1) === name,
      )
    )
      return;
    if (jobs.length < 100)
      throw new Error(
        "Missing verified release job. Re-run failed jobs on the original run " +
          receipt.runId +
          " before recovery.",
      );
  }
}

async function locate(api: Api, context: ReleaseContext) {
  const refs = (await api("git/matching-refs/heads/" + branch)) as {
    ref: string;
    object: { sha: string };
  }[];
  const current = refs.find((item) => item.ref === ref);
  const path = context.channel + "/" + context.sourceSha + ".json";
  if (!current) return { path };
  const head = current.object.sha;
  if (!isReleaseSource(head)) throw new Error("Invalid evidence branch");
  const commit = (await api("git/commits/" + head)) as {
    tree: { sha: string };
  };
  const tree = commit.tree.sha;
  const entries = (await api("git/trees/" + tree + "?recursive=1")) as {
    truncated: boolean;
    tree: { path: string; sha: string }[];
  };
  if (entries.truncated) throw new Error("Incomplete evidence index");
  const blob = entries.tree.find((entry) => entry.path === path);
  if (!blob) return { head, tree, path };
  const data = (await api("git/blobs/" + blob.sha)) as { content: string };
  const receipt = JSON.parse(
    Buffer.from(data.content, "base64").toString(),
  ) as Evidence;
  if (!receipt) throw new Error("Malformed release evidence");
  return { head, tree, path, receipt };
}

export async function findEvidence(
  api: Api,
  repository: string,
  context: ReleaseContext,
  history?: readonly string[],
) {
  const { head, path, receipt } = await locate(api, context);
  if (!receipt) return;
  validate(receipt, repository, context);
  await authenticate(
    api,
    receipt,
    history ?? (await evidenceHistory(process.cwd())),
  );
  return {
    receipt,
    url: "https://github.com/" + repository + "/blob/" + head + "/" + path,
  };
}

export async function readEvidence(
  api: Api,
  repository: string,
  context: ReleaseContext,
  history?: readonly string[],
) {
  const result = await findEvidence(api, repository, context, history);
  if (!result) throw new Error("Missing release evidence");
  return result;
}

export async function reserveEvidence(
  api: Api,
  repository: string,
  context: ReleaseContext,
  receipt: Evidence,
  history?: readonly string[],
) {
  validate(receipt, repository, context);
  const commits = history ?? (await evidenceHistory(process.cwd()));
  validateHistory(receipt, commits);
  await authenticateRun(api, receipt, commits);
  const current = await locate(api, context);
  if (current.receipt) {
    validate(current.receipt, repository, context);
    // A failed-job retry can repeat the write before Verified has run.
    if (evidenceDigest(current.receipt) === evidenceDigest(receipt)) return;
    await authenticate(api, current.receipt, commits);
    if (
      current.receipt.benchmarkSha256 !== receipt.benchmarkSha256 ||
      current.receipt.standaloneSha256 !== receipt.standaloneSha256 ||
      !names.every(
        (name) => current.receipt!.packages[name] === receipt.packages[name],
      )
    )
      throw new Error("Conflicting published benchmark or package integrities");
    return;
  }
  const tree = (await api("git/trees", "POST", {
    base_tree: current.tree,
    tree: [
      {
        path: current.path,
        mode: "100644",
        type: "blob",
        content: JSON.stringify(receipt) + "\n",
      },
    ],
  })) as { sha: string };
  const commit = (await api("git/commits", "POST", {
    message:
      "Reserve release evidence for " +
      context.channel +
      " " +
      context.sourceSha,
    tree: tree.sha,
    parents: current.head ? [current.head] : [],
  })) as { sha: string };
  if (current.head)
    await api("git/refs/heads/" + branch, "PATCH", {
      sha: commit.sha,
      force: false,
    });
  else await api("git/refs", "POST", { ref, sha: commit.sha });
}
