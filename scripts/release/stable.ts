import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { authenticateAttribution } from "./attribution.ts";
import { api } from "./canary-controller.ts";
import { type Api, mainHistory } from "./canary-state.ts";
import { releaseContext } from "./context.ts";
import type { generateVersionTree } from "./create-release-pr.ts";
import { evidenceHistory, readEvidence } from "./evidence.ts";
import {
  canaryVersion,
  isReleaseSource,
  releaseBotId,
  releaseBranch as branch,
  releaseBranchRef,
} from "./identity.ts";

type Pull = {
  user: { id: number };
  base: { ref: string; repo: { full_name: string } };
  head: { ref: string; sha: string; repo: { full_name: string } };
  merged_at: string | null;
  merge_commit_sha: string | null;
  state: string;
};
type Commit = {
  message: string;
  sha: string;
  tree: { sha: string };
  parents: { sha: string }[];
};

async function regenerate(root: string, base: string, snapshot: string) {
  const temp = await mkdtemp(join(tmpdir(), "ast-mcp-proof-"));
  const checkout = join(temp, "base");
  try {
    await Bun.$`git worktree add --detach ${checkout} ${base}`
      .cwd(root)
      .quiet();
    try {
      const bun = process.env.BASE_BUN || process.execPath;
      const manifest = await Bun.file(join(checkout, "package.json")).json();
      const version = (await Bun.$`${bun} --version`.quiet().text()).trim();
      if (manifest.packageManager !== "bun@" + version)
        throw new Error("Wrong release generator runtime");
      await Bun.$`${bun} ci --ignore-scripts`.cwd(checkout).quiet();
      // Load the generator and its dependency graph in the authenticated
      // checkout, not from the potentially newer proof controller.
      const script =
        'import {generateVersionTree} from "./scripts/release/create-release-pr.ts"; console.log(JSON.stringify(await generateVersionTree(process.cwd(), process.env.AST_MCP_ATTRIBUTION)))';
      return (await Bun.$`${bun} -e ${script}`
        .env({ ...process.env, AST_MCP_ATTRIBUTION: snapshot })
        .cwd(checkout)
        .quiet()
        .json()) as Awaited<ReturnType<typeof generateVersionTree>>;
    } finally {
      await Bun.$`git worktree remove --force ${checkout}`.cwd(root).quiet();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function proveCandidate(
  root: string,
  request: Api,
  repository: string,
  source: string,
  mode: "open" | "auto" | "recover",
  verify: PickEvidence = readEvidence,
  generate = regenerate,
) {
  const history = await mainHistory(root);
  const index = history.indexOf(source);
  const base = history[index + 1];
  if (mode === "auto" && index === history.length - 1 && index >= 0) return;
  if (index < 0 || !base || (mode === "open" && index !== 0))
    throw new Error("Expected candidate in trusted first-parent history");
  const open = mode === "open";
  const main = async () =>
    ((await request("git/ref/heads/main")) as { object: { sha: string } })
      .object.sha;
  if (open && (await main()) !== base) throw new Error("Stale release base");
  const pulls = (await request(
    open
      ? "pulls?state=open&base=main&head=" +
          repository.split("/")[0] +
          ":" +
          branch
      : "commits/" + source + "/pulls?per_page=100",
  )) as Pull[];
  if (pulls.length >= 100) throw new Error("Incomplete candidate listing");
  const matches = pulls.filter(
    (pr) => pr.head.ref === branch && (open || pr.merge_commit_sha === source),
  );
  const version = async (sha: string) =>
    (await Bun.$`git show ${sha + ":package.json"}`.cwd(root).quiet().json())
      .version;
  if (
    mode === "auto" &&
    !matches.length &&
    (await version(source)) === (await version(base))
  )
    return;
  const pr = matches[0];
  if (
    matches.length !== 1 ||
    !pr ||
    pr.user.id !== releaseBotId ||
    pr.base.ref !== "main" ||
    pr.base.repo.full_name !== repository ||
    pr.head.repo.full_name !== repository ||
    !isReleaseSource(pr.head.sha) ||
    (open
      ? pr.state !== "open" || pr.merged_at !== null || pr.head.sha !== source
      : pr.state !== "closed" || !pr.merged_at)
  )
    throw new Error("Unauthenticated release PR");
  // Squash merges omit the candidate from main's ancestry. Read its immutable
  // Git object through GitHub rather than relying on a surviving branch.
  const head = (await request("git/commits/" + pr.head.sha)) as Commit;
  const parents = (
    await Bun.$`git show -s --format=%P ${source}`.cwd(root).quiet().text()
  )
    .trim()
    .split(" ");
  if (
    head.sha !== pr.head.sha ||
    head.parents.length !== 1 ||
    head.parents[0]!.sha !== base ||
    (parents.length !== 1 && (parents.length !== 2 || parents[1] !== head.sha))
  )
    throw new Error("Unexpected candidate ancestry");
  const tree = async (sha: string) =>
    (
      await Bun.$`git rev-parse ${sha + "^{tree}"}`.cwd(root).quiet().text()
    ).trim();
  const trusted = await evidenceHistory(root);
  const canary = async (sha: string) =>
    verify(
      request,
      repository,
      releaseContext("canary", sha, await tree(sha), canaryVersion(sha)),
      trusted,
    );
  await canary(base);
  if (!open) await canary(source);
  const snapshot = await authenticateAttribution(
    request,
    repository,
    base,
    head.message,
  );
  const candidate = await generate(root, base, snapshot);
  if (
    !candidate ||
    candidate.tree !== head.tree.sha ||
    candidate.tree !== (await tree(source)) ||
    candidate.version !== (await version(source))
  )
    throw new Error("Release tree or version mismatch");
  if (open && (await main()) !== base) throw new Error("Stale release base");
  return source;
}
type PickEvidence = (
  ...args: Parameters<typeof readEvidence>
) => Promise<unknown>;

export async function runProof(
  root: string,
  env: NodeJS.ProcessEnv,
  request: Api,
  prove = proveCandidate,
) {
  const {
    GITHUB_REPOSITORY,
    GITHUB_SHA,
    GITHUB_REF,
    EXPECTED_SHA,
    STABLE_SHA,
    CANARY_SHA,
    GITHUB_OUTPUT,
  } = env;
  const mode = EXPECTED_SHA ? "open" : STABLE_SHA ? "recover" : "auto";
  if (
    [EXPECTED_SHA, STABLE_SHA, CANARY_SHA].filter(Boolean).length > 1 ||
    GITHUB_REF !== (EXPECTED_SHA ? releaseBranchRef : "refs/heads/main") ||
    GITHUB_SHA !==
      (await Bun.$`git rev-parse HEAD`.cwd(root).quiet().text()).trim()
  )
    throw new Error("Unexpected proof checkout");
  const sha = await prove(
    root,
    request,
    GITHUB_REPOSITORY!,
    EXPECTED_SHA || STABLE_SHA || CANARY_SHA || GITHUB_SHA,
    mode,
  );
  if (sha) await appendFile(GITHUB_OUTPUT!, "approved=" + sha + "\n");
}

if (import.meta.main) await runProof(process.cwd(), process.env, api);
