export type Api = (
  path: string,
  method?: string,
  body?: object,
) => Promise<unknown>;
type Run = { event: string; head_sha: string; display_title: string };
const prefix = "heads/automation/canary-";
const shaPattern = /^[0-9a-f]{40}$/u;

// Both refs only move by fast-forward. A stale read cannot roll either back:
// GitHub rejects conflicting creation or a non-fast-forward PATCH.
async function marker(api: Api, key: string) {
  const ref = prefix + key;
  const refs = (await api("git/matching-refs/" + ref)) as {
    ref: string;
    object: { sha: string };
  }[];
  const current = refs.find((item) => item.ref === "refs/" + ref);
  if (current && !shaPattern.test(current.object.sha))
    throw new Error("Invalid canary marker");
  return {
    sha: current?.object.sha,
    async advance(sha: string) {
      if (current) await api("git/refs/" + ref, "PATCH", { sha, force: false });
      else await api("git/refs", "POST", { ref: "refs/" + ref, sha });
    },
  };
}

export async function reserveCanary(
  api: Api,
  history: string[],
  source: string,
) {
  const index = history.indexOf(source);
  if (index < 0) throw new Error("Canary is not on main after cutover");
  const watermark = await marker(api, "watermark");
  if (watermark.sha && history.indexOf(watermark.sha) < index)
    return "historical";
  await watermark.advance(source);
  return "rolling";
}

export async function reconcileCanaries(
  api: Api,
  history: string[],
  push: boolean,
) {
  const cursor = await marker(api, "cursor");
  const index = cursor.sha ? history.indexOf(cursor.sha) : history.length;
  if (index < 0) throw new Error("Canary cursor outside main history");
  // Push CI owns its tip. The schedule also catches GitHub-suppressed pushes.
  const pending = history
    .slice(push ? 1 : 0, index)
    .reverse()
    .slice(0, 10);
  if (!pending.length) return;
  const seen = new Set<string>();
  for (let page = 1; ; page++) {
    const { workflow_runs: runs } = (await api(
      "actions/workflows/ci.yml/runs?branch=main&per_page=100&page=" + page,
    )) as { workflow_runs: Run[] };
    for (const run of runs) {
      if (run.event === "push") seen.add(run.head_sha);
      if (
        run.event === "workflow_dispatch" &&
        run.display_title.startsWith("Canary recovery ")
      )
        seen.add(run.display_title.slice("Canary recovery ".length));
    }
    if (runs.length < 100 || pending.every((sha) => seen.has(sha))) break;
  }
  for (const sha of pending) {
    // A failed run still counts as requested. Recovery is explicit, not an
    // unbounded scheduled retry loop.
    if (!seen.has(sha))
      await api("actions/workflows/ci.yml/dispatches", "POST", {
        ref: "main",
        inputs: { canary_sha: sha },
      });
  }
  await cursor.advance(pending.at(-1)!);
}

export async function mainHistory(
  root: string,
  ref: "HEAD" | "refs/remotes/origin/main" = "HEAD",
) {
  const cutover = (
    await Bun.$`git log --first-parent --diff-filter=A --format=%H ${ref} -- .github/workflows/canary-reconcile.yml`
      .cwd(root)
      .quiet()
      .text()
  )
    .trim()
    .split("\n")
    .at(-1)!;
  if (!shaPattern.test(cutover)) throw new Error("Missing canary cutover");
  const history = (
    await Bun.$`git rev-list --first-parent ${ref}`.cwd(root).quiet().text()
  )
    .trim()
    .split("\n");
  return history.slice(0, history.indexOf(cutover) + 1);
}

// GitHub can rerun only failed jobs. Never rely solely on the output of a
// reservation job that might have succeeded before a newer workflow ran.
export async function publicationMode(
  source: string,
  mode: string,
  history: ReadonlySet<string>,
  read: Api,
) {
  if (mode !== "rolling") return mode;
  const watermark = await marker(read, "watermark");
  if (!watermark.sha) throw new Error("Missing publication watermark");
  if (watermark.sha === source) return "rolling";
  // A stale replica can still show an ancestor immediately after promotion.
  // Do not burn the immutable version under a historical tag in that case.
  if (history.has(watermark.sha))
    throw new Error("Stale publication watermark");
  return "historical";
}
