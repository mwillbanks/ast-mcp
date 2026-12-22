import { api } from "./canary-controller.ts";
import { type Api, mainHistory } from "./canary-state.ts";
import { prepareVersion } from "./changesets/documents.ts";
import { releaseContext } from "./context.ts";
import { readEvidence } from "./evidence.ts";

const branch = "chore/changesets-release";
const ref = "refs/heads/" + branch;
const sha = /^[0-9a-f]{40}$/u;

// Both creation and merge verification run on a disposable checkout of the
// qualified base. Compare Git trees, not timestamps or PR descriptions.
export async function generateVersionTree(root: string) {
  if ((await Bun.$`git status --porcelain`.cwd(root).quiet().text()).trim())
    throw new Error("Expected clean version checkout");
  const version = await prepareVersion(root);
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
    !expected ||
    !sha.test(expected) ||
    pr.head.sha !== expected ||
    pr.head.ref !== branch ||
    pr.head.repo.full_name !== repository ||
    pr.state !== state ||
    pr.base.ref !== "main" ||
    pr.user.id !== 41898282 ||
    !Number.isSafeInteger(pr.number) ||
    pr.number <= 0
  )
    throw new Error("Unexpected version PR");
}

export async function updateVersionPr(
  request: Api,
  repository: string,
  history: string[],
  candidate: { base: string; version: string; url: string; runId: string },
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
  else {
    // A merged PR can disappear along with its branch. Do not recreate it
    // when an older workflow is retried after main has advanced.
    const main = (await request("git/ref/heads/main")) as {
      object: { sha: string };
    };
    if (main.object.sha !== candidate.base) return;
    if (lease !== undefined) {
      const previous = (await list("closed"))[0];
      if (!previous) throw new Error("Unexpected version PR ownership");
      checkPull(previous, repository, lease, "closed");
    }
  }
  if (lease !== undefined) {
    if (!sha.test(lease)) throw new Error("Invalid version branch");
    const { parents } = (await request("git/commits/" + lease)) as {
      parents: { sha: string }[];
    };
    if (parents.length !== 1)
      throw new Error("Unexpected version branch history");
    // An older workflow cannot see a newer base in its first-parent history.
    if (!history.includes(parents[0]!.sha)) return;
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
  const context = releaseContext("canary", base, tree, "0.0.0-canary-g" + base);
  const { receipt, url } = await verify(request, repository, context, history);
  const candidate = await generateVersionTree(root);
  if (candidate) {
    await updateVersionPr(
      request,
      repository,
      history,
      { base, version: candidate.version, url, runId: receipt.runId },
      async (lease, title) => {
        const head = (
          await Bun.$`git -c 'user.name=github-actions[bot]' -c 'user.email=41898282+github-actions[bot]@users.noreply.github.com' commit-tree ${candidate.tree} -p ${base} -m ${title}`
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
