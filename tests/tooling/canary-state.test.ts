import { expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  githubApi,
  runController,
} from "../../scripts/release/canary-controller.ts";
import {
  mainHistory,
  publicationMode,
  reconcileCanaries,
  reserveCanary,
} from "../../scripts/release/canary-state.ts";
import { evidenceHistory } from "../../scripts/release/evidence.ts";
import { removeTempDirectory } from "../support/temp-directory.ts";

const [newest, middle, oldest] = [
  "a".repeat(40),
  "b".repeat(40),
  "c".repeat(40),
] as const;
const commits = [newest, middle, oldest];
const ref = (key: string, sha: string) => [
  { ref: "refs/heads/automation/canary-" + key, object: { sha } },
];

test("reserve before publishing and never move the watermark backwards on retries", async () => {
  const writes: object[] = [];
  let state: ReturnType<typeof ref> = [];
  const api = async (path: string, method?: string, body?: object) => {
    if (!method) return state;
    writes.push({ path, method, body });
    state = ref("watermark", (body as { sha: string }).sha);
  };
  await expect(reserveCanary(api, commits, "d".repeat(40))).rejects.toThrow(
    "not on main",
  );
  expect(await reserveCanary(api, commits, middle)).toBe("rolling");
  const history = new Set([middle, oldest]);
  await expect(
    publicationMode(newest, "rolling", new Set(commits), api),
  ).rejects.toThrow("Stale publication watermark");
  expect(await publicationMode(middle, "rolling", history, api)).toBe(
    "rolling",
  );
  expect(await reserveCanary(api, commits, newest)).toBe("rolling");
  expect(await reserveCanary(api, commits, middle)).toBe("historical");
  expect(await reserveCanary(api, [middle, oldest], middle)).toBe("historical");
  expect(await publicationMode(middle, "rolling", history, api)).toBe(
    "historical",
  );
  expect(await publicationMode(middle, "historical", history, api)).toBe(
    "historical",
  );
  expect(writes).toEqual([
    {
      path: "git/refs",
      method: "POST",
      body: { ref: "refs/heads/automation/canary-watermark", sha: middle },
    },
    {
      path: "git/refs/heads/automation/canary-watermark",
      method: "PATCH",
      body: { sha: newest, force: false },
    },
  ]);
  await expect(
    publicationMode(middle, "rolling", history, async () => []),
  ).rejects.toThrow("Missing publication watermark");
  await expect(
    reserveCanary(async () => ref("watermark", "bad"), commits, middle),
  ).rejects.toThrow("Invalid canary marker");
  await expect(
    reserveCanary(
      async (_, method) => {
        if (method) throw new Error("Conflict");
        return ref("watermark", middle);
      },
      commits,
      middle,
    ),
  ).rejects.toThrow("Conflict");
});

test("reconcile batched pushes and suppressed tips without replaying accepted or failed requests", async () => {
  const dispatches: string[] = [];
  let state: ReturnType<typeof ref> = [];
  const api = async (path: string, method?: string, body?: object) => {
    if (path.startsWith("git/matching")) return state;
    if (path.startsWith("git/refs")) {
      state = ref("cursor", (body as { sha: string }).sha);
      return;
    }
    if (method === "POST") {
      expect(path).toBe("actions/workflows/ci.yml/dispatches");
      dispatches.push(
        (body as { inputs: { canary_sha: string } }).inputs.canary_sha,
      );
      return;
    }
    return {
      workflow_runs: path.endsWith("page=1")
        ? Array(100).fill({ event: "pull_request" })
        : [
            { event: "push", head_sha: oldest, conclusion: "failure" },
            {
              event: "workflow_dispatch",
              display_title: "Canary recovery " + "d".repeat(40),
            },
          ],
    };
  };
  const batch = [newest, middle, "d".repeat(40), oldest];
  await reconcileCanaries(api, batch, true);
  expect(dispatches).toEqual([middle]);
  await reconcileCanaries(api, batch, false);
  await reconcileCanaries(api, batch, false);
  expect(dispatches).toEqual([middle, newest]);
  await expect(reconcileCanaries(api, [middle], false)).rejects.toThrow(
    "outside main history",
  );
});

test("bound catch-up batches and do not checkpoint an unsuccessful dispatch", async () => {
  const history = Array.from({ length: 12 }, (_, i) =>
    i.toString(16).repeat(40),
  );
  const requests: object[] = [];
  const api = async (path: string, method?: string, body?: object) => {
    if (method) requests.push(body!);
    else if (path.startsWith("git/")) return [];
    else return { workflow_runs: [] };
  };
  await reconcileCanaries(api, history, false);
  expect(requests).toHaveLength(11);
  expect(requests.at(-1)).toMatchObject({ sha: history[2] });
  await expect(
    reconcileCanaries(
      async (path, method, body) => {
        if (path.endsWith("/dispatches")) throw new Error("Unavailable");
        return api(path, method, body);
      },
      history,
      false,
    ),
  ).rejects.toThrow("Unavailable");
  expect(requests).toHaveLength(11);
});

test("the first main commit containing the reconciler bounds catch-up", async () => {
  const root = await mkdtemp(join(tmpdir(), "canary-cutover-"));
  try {
    await Bun.$`git init -b main`.cwd(root).quiet();
    const commit = async () => {
      await Bun.$`git -c user.name=test -c user.email=test@example.com -c commit.gpgSign=false -c core.hooksPath=/dev/null commit --allow-empty -m fixture`
        .cwd(root)
        .quiet();
      return (await Bun.$`git rev-parse HEAD`.cwd(root).quiet().text()).trim();
    };
    await commit();
    await expect(mainHistory(root)).rejects.toThrow("Missing canary cutover");
    await mkdir(join(root, ".github/workflows"), { recursive: true });
    await Bun.write(
      join(root, ".github/workflows/canary-reconcile.yml"),
      "name: Canary",
    );
    await Bun.$`git add .github`.cwd(root).quiet();
    const first = await commit();
    const second = await commit();
    expect(await mainHistory(root)).toEqual([second, first]);
    // An earlier controller reruns after a later main workflow qualified its source.
    await Bun.$`git update-ref refs/remotes/origin/main ${second}`
      .cwd(root)
      .quiet();
    await Bun.$`git switch --detach ${first}`.cwd(root).quiet();
    expect(await evidenceHistory(root)).toEqual([second, first]);
    expect(await mainHistory(root)).toEqual([first]);
  } finally {
    await removeTempDirectory(root);
  }
});

test("canary controller reserves the tip and leaves push reconciliation to CI", async () => {
  const root = await mkdtemp(join(tmpdir(), "canary-control-"));
  try {
    const output = join(root, "output");
    const writes: string[] = [];
    const request = async (path: string, method?: string) => {
      if (method) writes.push(path);
      return [];
    };
    await runController("reserve", commits, request, {
      SOURCE_SHA: newest,
      GITHUB_OUTPUT: output,
    });
    expect(await Bun.file(output).text()).toBe("mode=rolling\n");
    await runController("reconcile", [newest], request, {
      GITHUB_EVENT_NAME: "push",
    });
    expect(writes).toEqual(["git/refs"]);
    await expect(runController("invalid", [], request, {})).rejects.toThrow(
      "Expected reserve",
    );
  } finally {
    await removeTempDirectory(root);
  }
});

test("GitHub transport forwards JSON and accepts empty dispatch responses", async () => {
  const request = githubApi([
    process.execPath,
    "-e",
    'if (Bun.argv.includes("--input")) console.log(await Bun.stdin.text());',
    "--",
  ]);
  expect(await request("git/refs", "POST", { sha: newest })).toEqual({
    sha: newest,
  });
  expect(await request("actions")).toBeNull();
});
