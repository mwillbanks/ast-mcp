import { attributionTrailer, authenticateAttribution } from "./attribution.ts";
import { api } from "./canary-controller.ts";
import { type Api, mainHistory } from "./canary-state.ts";
import { prepareVersion } from "./changesets/documents.ts";
import { releaseContext } from "./context.ts";
import { evidenceHistory, readEvidence } from "./evidence.ts";
import {
  canaryVersion,
  isReleaseSource,
  releaseBotEmail,
  releaseBotId,
  releaseBotName,
  releaseBranch as branch,
  releaseBranchRef as ref,
} from "./identity.ts";

// Both creation and merge verification run on a disposable checkout of the
// qualified base. Compare Git trees, not timestamps or PR descriptions.
export async function generateVersionTree(root: string, snapshot?: string) {
  if ((await Bun.$`git status --porcelain`.cwd(root).quiet().text()).trim())
    throw new Error("Expected clean version checkout");
  const version = await prepareVersion(
    root,
    snapshot ? { AST_MCP_ATTRIBUTION: snapshot } : undefined,
  );
  if (!version) return null;
  await Bun.$`git add -A`.cwd(root).quiet();
  const tree = (await Bun.$`git write-tree`.cwd(root).quiet().text()).trim();
  return { version, tree };
}

type Pull = {
  title: string;
  body: string | null;
  number: number;
  state: string;
  user: { id: number };
  base: { ref: string };
  head: { ref: string; sha: string; repo: { full_name: string } };
};
function checkPull(
  pr: Pull,
  repository: string,
  expected: string | undefined,
  state = "open",
) {
  if (
    !isReleaseSource(expected) ||
    pr.head.sha !== expected ||
    pr.head.ref !== branch ||
    pr.head.repo.full_name !== repository ||
    pr.state !== state ||
    pr.base.ref !== "main" ||
    pr.user.id !== releaseBotId ||
    !Number.isSafeInteger(pr.number) ||
    pr.number <= 0
  )
    throw new Error("Unexpected version PR");
}

export async function updateVersionPr(
  request: Api,
  repository: string,
  history: string[],
  candidate: {
    base: string;
    version: string;
    url: string;
    runId: string;
    snapshot: string;
  },
  push: (
    lease: string | undefined,
    title: string,
  ) => Promise<{ head: string; rollback: () => Promise<void> }>,
) {
  const refs = (await request("git/matching-refs/heads/" + branch)) as {
    ref: string;
    object: { sha: string };
  }[];
  const lease = refs.find((item) => item.ref === ref)?.object.sha;
  const list = async (state: string) =>
    (await request(
      "pulls?state=" +
        state +
        "&base=main&head=" +
        repository.split("/")[0] +
        ":" +
        branch,
    )) as Pull[];
  const pulls = await list("open");
  if (pulls.length > 1) throw new Error("Unexpected version PR count");
  const existing = pulls[0];
  if (existing) checkPull(existing, repository, lease);
  // A historical retry must neither replace an open PR nor recreate a merged one.
  const main = (await request("git/ref/heads/main")) as {
    object: { sha: string };
  };
  if (main.object.sha !== candidate.base) return;
  if (!existing && lease !== undefined) {
    const previous = (await list("closed"))[0];
    if (!previous) throw new Error("Unexpected version PR ownership");
    checkPull(previous, repository, lease, "closed");
  }
  if (lease !== undefined) {
    if (!isReleaseSource(lease)) throw new Error("Invalid version branch");
    const { parents, message } = (await request("git/commits/" + lease)) as {
      message: string;
      parents: { sha: string }[];
    };
    if (parents.length !== 1)
      throw new Error("Unexpected version branch history");
    // An older workflow cannot see a newer base in its first-parent history.
    if (!history.includes(parents[0]!.sha)) return;
    // Capture can overlap another run. Check the actual leased head inside
    // the serialized writer before replacing a same-base candidate.
    if (
      parents[0]!.sha === candidate.base &&
      (await authenticateAttribution(
        request,
        repository,
        candidate.base,
        message,
      )) !== candidate.snapshot
    )
      throw new Error("Conflicting release attribution");
  }
  const title = "chore(release): release ast-mcp " + candidate.version;
  const body = [
    "Qualified base: " + candidate.base,
    "[Verified canary evidence](" + candidate.url + ")",
    "[Qualification run](https://github.com/" +
      repository +
      "/actions/runs/" +
      candidate.runId +
      ")",
  ].join("\n\n");
  const { head, rollback } = await push(lease, title);
  let created: Pull | undefined;
  try {
    const updated = existing
      ? await request("pulls/" + existing.number, "PATCH", { title, body })
      : await request("pulls", "POST", {
          title,
          body,
          head: branch,
          base: "main",
        });
    checkPull(updated as Pull, repository, head);
    if (!existing) created = updated as Pull;
    await request("actions/workflows/ci.yml/dispatches", "POST", {
      ref: branch,
      inputs: { expected_sha: head },
    });
  } catch (error) {
    // Restore metadata only after the reverse lease succeeds. A concurrent
    // writer owns both the new branch and its PR if that lease fails.
    try {
      await rollback();
      if (existing)
        await request("pulls/" + existing.number, "PATCH", {
          title: existing.title,
          body: existing.body,
        });
      else if (created && lease)
        await request("pulls/" + created.number, "PATCH", { state: "closed" });
    } catch (recovery) {
      throw new AggregateError(
        [error, recovery],
        "Version PR update and recovery failed",
        { cause: recovery },
      );
    }
    throw error;
  }
}

export async function refreshVersionPr(
  root: string,
  env: NodeJS.ProcessEnv,
  request: Api,
  verify: (
    request: Api,
    repository: string,
    context: ReturnType<typeof releaseContext>,
    history: readonly string[],
  ) => Promise<{ receipt: { runId: string }; url: string }> = readEvidence,
) {
  const repository = env.GITHUB_REPOSITORY!;
  const base = env.GITHUB_SHA!;
  const history = await mainHistory(root);
  if (history[0] !== base || env.GITHUB_REF !== "refs/heads/main")
    throw new Error("Expected trusted main checkout");
  const tree = (
    await Bun.$`git rev-parse HEAD^{tree}`.cwd(root).quiet().text()
  ).trim();
  const context = releaseContext("canary", base, tree, canaryVersion(base));
  const { receipt, url } = await verify(
    request,
    repository,
    context,
    await evidenceHistory(root),
  );
  const snapshot = env.AST_MCP_ATTRIBUTION!;
  const trailer = attributionTrailer(env.GITHUB_RUN_ID!, snapshot);
  const candidate = await generateVersionTree(root, snapshot);
  if (candidate) {
    await updateVersionPr(
      request,
      repository,
      history,
      { base, version: candidate.version, url, runId: receipt.runId, snapshot },
      async (lease, title) => {
        const head = (
          await Bun.$`git -c ${"user.name=" + releaseBotName} -c ${"user.email=" + releaseBotEmail} commit-tree ${candidate.tree} -p ${base} -m ${title} -m ${trailer}`
            .cwd(root)
            .quiet()
            .text()
        ).trim();
        // The previous commit may have arrived after checkout. Keep its
        // object available locally before advancing the remote ref.
        if (lease)
          await Bun.$`git -c credential.helper= -c 'credential.helper=!gh auth git-credential' fetch --no-tags origin ${lease}`
            .cwd(root)
            .quiet();
        const move = async (
          expected: string | undefined,
          target: string | undefined,
        ) => {
          const guard = "--force-with-lease=" + ref + ":" + (expected ?? "");
          await Bun.$`git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push ${guard} origin ${(target ?? "") + ":" + ref}`
            .cwd(root)
            .quiet();
        };
        await move(lease, head);
        return { head, rollback: () => move(head, lease) };
      },
    );
  }
}

if (import.meta.main) await refreshVersionPr(process.cwd(), process.env, api);
