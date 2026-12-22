import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { api } from "./canary-controller.ts";
import type { Api } from "./canary-state.ts";
import { prepareVersion } from "./changesets/documents.ts";
import { authenticateJob } from "./evidence.ts";
import {
  isReleaseSource,
  releaseBranch,
  releaseBranchRef,
} from "./identity.ts";

const marker = "Changesets-attribution: ";

export function attributionDigest(snapshot: string) {
  if (typeof snapshot !== "string" || !/^[\w-]{1,65536}$/u.test(snapshot))
    throw new Error("Invalid or oversized attribution");
  return new Bun.CryptoHasher("sha256").update(snapshot).digest("hex");
}

export function attributionTrailer(runId: string, snapshot: string) {
  attributionDigest(snapshot);
  if (!/^[1-9]\d*$/u.test(runId)) throw new Error("Invalid attribution run");
  return marker + runId + ":" + snapshot;
}

// The commit is available even after squash and branch deletion. Its message
// is untrusted until a successful main job at the exact base attests the bytes.
export async function authenticateAttribution(
  request: Api,
  repository: string,
  base: string,
  message: string,
) {
  const trailer = message.trimEnd().split("\n").at(-1)!;
  const [runId, snapshot] = trailer.slice(marker.length).split(":");
  if (!runId || !snapshot || trailer !== attributionTrailer(runId, snapshot))
    throw new Error("Missing attribution receipt");
  await authenticateJob(
    request,
    { repository, runId, workflowSha: base },
    [base],
    "Attribution " + attributionDigest(snapshot),
  );
  return snapshot;
}

export async function captureAttribution(
  root: string,
  request: Api,
  repository: string,
  base: string,
) {
  const refs = (await request("git/matching-refs/heads/" + releaseBranch)) as {
    ref: string;
    object: { sha: string };
  }[];
  const head = refs.find((item) => item.ref === releaseBranchRef)?.object.sha;
  if (head) {
    if (!isReleaseSource(head)) throw new Error("Invalid version branch");
    const commit = (await request("git/commits/" + head)) as {
      parents: { sha: string }[];
      message: string;
    };
    if (commit.parents.length === 1 && commit.parents[0]!.sha === base)
      return authenticateAttribution(request, repository, base, commit.message);
  }
  const directory = await mkdtemp(join(tmpdir(), "changeset-attribution-"));
  try {
    const path = join(directory, "prefixes");
    if (!(await prepareVersion(root, { AST_MCP_CAPTURE: path }))) return;
    const entries = (await readFile(path, "utf8"))
      .trimEnd()
      .split("\n")
      .sort()
      .map((line) => JSON.parse(line));
    return Buffer.from(JSON.stringify(entries)).toString("base64url");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function attributionCommand(
  root: string,
  request: Api,
  env: Record<string, string | undefined>,
) {
  const snapshot = await captureAttribution(
    root,
    request,
    env.GITHUB_REPOSITORY!,
    env.GITHUB_SHA!,
  );
  if (snapshot)
    await appendFile(
      env.GITHUB_OUTPUT!,
      "digest=" + attributionDigest(snapshot) + "\nsnapshot=" + snapshot + "\n",
    );
}

if (import.meta.main) await attributionCommand(process.cwd(), api, process.env);
