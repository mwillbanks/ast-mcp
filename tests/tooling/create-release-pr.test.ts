import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { attributionDigest } from "../../scripts/release/attribution.ts";
import type { Api } from "../../scripts/release/canary-state.ts";
import {
  generateVersionTree,
  refreshVersionPr,
  updateVersionPr,
} from "../../scripts/release/create-release-pr.ts";
import {
  formatterFixture,
  frozenFixture,
} from "../support/release-attribution.ts";

const base = "1".repeat(40);
const prior = "2".repeat(40);
const head = "3".repeat(40);
const repository = "owner/repo";
const branch = "chore/changesets-release";
const ref = "refs/heads/" + branch;
const pull = {
  title: "old",
  body: "old body",
  number: 12,
  state: "open",
  user: { id: 41898282 },
  base: { ref: "main" },
  head: { ref: branch, sha: prior, repo: { full_name: repository } },
};
function fixture(
  previous: typeof pull | null,
  parent = prior,
  result = head,
  main = base,
  failure = "",
  closed?: typeof pull | null,
) {
  const writes: unknown[] = [];
  const api: Api = async (path, method, body) => {
    if (method) writes.push([path, method, body]);
    if (path === failure && writes.length <= 3) throw new Error("outage");
    if (path.startsWith("pulls?state=closed")) return closed ? [closed] : [];
    if (path.startsWith("git/matching-refs/"))
      return previous || closed !== undefined
        ? [{ ref, object: { sha: prior } }]
        : [];
    if (path === "git/ref/heads/main") return { object: { sha: main } };
    if (path.startsWith("pulls?")) return previous ? [previous] : [];
    if (path.startsWith("git/commits/")) return { parents: [{ sha: parent }] };
    if (path.startsWith("pulls"))
      return { ...pull, head: { ...pull.head, sha: result } };
    if (path.startsWith("actions/")) return;
    throw new Error(path);
  };
  const run = () =>
    updateVersionPr(
      api,
      repository,
      [base, prior],
      {
        base,
        version: "1.2.4",
        url: "https://proof",
        runId: "42",
        snapshot: "fixture",
      },
      async (lease, title) => {
        writes.push({ lease, title });
        return {
          head,
          rollback: async () => {
            if (failure === "rollback") throw new Error("lease mismatch");
            writes.push({ expected: head, restore: lease });
          },
        };
      },
    );
  return { writes, run };
}
for (const previous of [pull, null]) {
  test(
    "publish and qualify exact " +
      (previous ? "updated" : "new") +
      " candidate",
    async () => {
      const { run, writes } = fixture(previous);
      await run();
      expect(writes).toEqual([
        {
          lease: previous?.head.sha,
          title: "chore(release): release ast-mcp 1.2.4",
        },
        [
          previous ? "pulls/12" : "pulls",
          previous ? "PATCH" : "POST",
          expect.objectContaining({
            title: "chore(release): release ast-mcp 1.2.4",
            body: expect.stringContaining("https://proof"),
          }),
        ],
        [
          "actions/workflows/ci.yml/dispatches",
          "POST",
          { ref: branch, inputs: { expected_sha: head } },
        ],
      ]);
    },
  );
}
test("do not refresh an open PR from a stale base even with a valid lease", async () => {
  const { run, writes } = fixture(pull, prior, head, head);
  await run();
  expect(writes).toEqual([]);
});
test("do not replace a candidate from newer history", async () => {
  const { run, writes } = fixture(pull, head);
  await run();
  expect(writes).toEqual([]);
});
test("reject unexpected candidate ownership before pushing", async () => {
  for (const pr of [
    { ...pull, user: { id: 1 } },
    { ...pull, head: { ...pull.head, sha: head } },
  ]) {
    const { run, writes } = fixture(pr);
    await expect(run()).rejects.toThrow("Unexpected version PR");
    expect(writes).toEqual([]);
  }
});
test("reject moved head before dispatch", async () => {
  const { run, writes } = fixture(pull, prior, prior);
  await expect(run()).rejects.toThrow("Unexpected version PR");
  expect(writes).toHaveLength(4);
});
for (const path of ["pulls/12", "actions/workflows/ci.yml/dispatches"]) {
  test("restore prior candidate after " + path + " fails", async () => {
    const { run, writes } = fixture(pull, prior, head, base, path);
    await expect(run()).rejects.toThrow("outage");
    expect(writes.slice(-2)).toEqual([
      { expected: head, restore: prior },
      ["pulls/12", "PATCH", { title: "old", body: "old body" }],
    ]);
  });
}
test("require previous bot ownership for leftover branches", async () => {
  for (const closed of [
    null,
    { ...pull, state: "closed", user: { id: 1 } },
    { ...pull, state: "closed", head: { ...pull.head, sha: head } },
  ]) {
    const { run, writes } = fixture(null, prior, head, base, "", closed);
    await expect(run()).rejects.toThrow("Unexpected version PR");
    expect(writes).toEqual([]);
  }
  const { run, writes } = fixture(
    null,
    prior,
    head,
    base,
    "actions/workflows/ci.yml/dispatches",
    { ...pull, state: "closed" },
  );
  await expect(run()).rejects.toThrow("outage");
  expect(writes.slice(-2)).toEqual([
    { expected: head, restore: prior },
    ["pulls/12", "PATCH", { state: "closed" }],
  ]);
});
test("never resurrect a merged candidate on a stale retry", async () => {
  const { run, writes } = fixture(null, prior, head, head);
  await run();
  expect(writes).toEqual([]);
});
test("regenerate the same complete tree and ignore empty intent", async () => {
  const root = await mkdtemp(join(tmpdir(), "version-pr-"));
  try {
    await mkdir(join(root, ".changeset"));
    await writeFile(join(root, ".gitattributes"), "* text=auto eol=lf\n");
    await mkdir(join(root, ".github/workflows"), { recursive: true });
    await writeFile(
      join(root, ".github/workflows/canary-reconcile.yml"),
      "name: Stub",
    );
    await mkdir(join(root, "website/content/docs/releases"), {
      recursive: true,
    });
    await writeFile(
      join(root, ".changeset/config.json"),
      JSON.stringify({
        baseBranch: "main",
        commit: false,
        changelog: ["../formatter.ts", { repo: "owner/repo" }],
      }),
    );
    await writeFile(join(root, "formatter.ts"), formatterFixture());
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: "@mwillbanks/ast-mcp", version: "1.2.3" }),
    );
    await writeFile(join(root, "README.md"), "Available since NEXT_RELEASE.\n");
    await writeFile(
      join(root, "website/content/docs/releases/1.2.3.mdx"),
      "History.\n",
    );
    await writeFile(join(root, "CHANGELOG.md"), "# Changelog\n");
    await writeFile(join(root, ".changeset/empty.md"), "---\n---\n");
    await writeFile(join(root, ".gitattributes"), "* text=auto eol=lf\n");
    await Bun.$`git init -b main`.cwd(root).quiet();
    const commit = async () =>
      Bun.$`git add -A && git -c core.hooksPath=/dev/null -c commit.gpgSign=false -c user.name=test -c user.email=test@example.org commit -m test`
        .cwd(root)
        .quiet();
    await commit();
    expect(await generateVersionTree(root)).toBeNull();
    await writeFile(
      join(root, ".changeset/bump.md"),
      '---\n"@mwillbanks/ast-mcp": patch\n---\nFix handling.\n',
    );
    await expect(generateVersionTree(root)).rejects.toThrow("clean");
    await commit();
    // Simulate an existing version branch in the temporary local remote.
    await Bun.$`git branch ${branch} HEAD`.cwd(root).quiet();
    const clone = await mkdtemp(join(tmpdir(), "version-pr-clone-"));
    try {
      await Bun.$`git clone --local ${root} ${clone}`.quiet();
      const snapshot = await frozenFixture(root);
      // Both read-only jobs see the base before either writer takes the lease.
      const queued = await frozenFixture(root, {
        login: "renamed",
        number: 987,
      });
      expect(queued).not.toBe(snapshot);
      const result = await generateVersionTree(root, snapshot);
      expect(result?.version).toBe("1.2.4");
      const source = (
        await Bun.$`git rev-parse HEAD`.cwd(clone).quiet().text()
      ).trim();
      const env = {
        GITHUB_SHA: source,
        GITHUB_RUN_ID: "57",
        AST_MCP_ATTRIBUTION: snapshot,
        GITHUB_REPOSITORY: repository,
        GITHUB_REF: "refs/heads/main",
      };
      const calls: string[] = [];
      const original = { ...pull, head: { ...pull.head, sha: source } };
      const previous = (
        await Bun.$`git rev-parse HEAD^`.cwd(root).quiet().text()
      ).trim();
      const repo = { full_name: repository };
      let failDispatch = true;
      const request: Api = async (path, method, body) => {
        calls.push(path);
        if (path === "git/ref/heads/main") return { object: { sha: source } };
        if (path === "git/matching-refs/heads/" + branch)
          return [{ ref, object: { sha: original.head.sha } }];
        if (path === "git/commits/" + source)
          return { parents: [{ sha: previous }] };
        if (path === "git/commits/" + original.head.sha)
          return {
            parents: [{ sha: source }],
            message: await Bun.$`git log -1 --format=%B ${ref}`
              .cwd(root)
              .quiet()
              .text(),
          };
        if (path === "actions/runs/57")
          return {
            id: 57,
            head_branch: "main",
            head_sha: source,
            repository: repo,
            head_repository: repo,
            event: "push",
            path: ".github/workflows/ci.yml",
          };
        if (path.startsWith("actions/runs/57/jobs?"))
          return {
            jobs: [
              {
                name: "Attribution " + attributionDigest(snapshot),
                conclusion: "success",
                head_sha: source,
              },
            ],
          };
        if (path.startsWith("pulls?")) return [original];
        if (!method) return [];
        const revision = (
          await Bun.$`git rev-parse ${ref}`.cwd(root).quiet().text()
        ).trim();
        if (path === "pulls/12")
          return { ...pull, head: { ...pull.head, sha: revision } };
        if (failDispatch) throw new Error("dispatch failed");
        expect(body).toEqual({
          ref: branch,
          inputs: { expected_sha: revision },
        });
      };
      await expect(refreshVersionPr(clone, env, request)).rejects.toThrow(
        "Missing release evidence",
      );
      expect(calls.splice(0)).toEqual([
        "git/matching-refs/heads/automation/release-evidence",
      ]);
      // The clone has only a temporary local origin. Exercise the actual
      // leased ref update without contacting GitHub.
      const retry = await mkdtemp(join(tmpdir(), "version-pr-retry-"));
      try {
        await Bun.$`git clone --local ${root} ${retry}`.quiet();
        await expect(
          refreshVersionPr(retry, env, request, async () => ({
            url: "https://proof",
            receipt: { runId: "42" },
          })),
        ).rejects.toThrow("dispatch failed");
        expect(
          (await Bun.$`git rev-parse ${ref}`.cwd(root).quiet().text()).trim(),
        ).toBe(source);
      } finally {
        await rm(retry, { recursive: true, force: true });
      }
      failDispatch = false;
      await refreshVersionPr(
        clone,
        env,
        request,
        async (_api, _repository, context) => {
          expect(context.sourceSha).toBe(source);
          return { url: "https://proof", receipt: { runId: "42" } };
        },
      );
      expect(calls.at(-1)).toBe("actions/workflows/ci.yml/dispatches");
      const commit = (
        await Bun.$`git log -1 --format=%P:%T ${ref}`.cwd(root).quiet().text()
      ).trim();
      expect(commit).toBe(source + ":" + result!.tree);
      expect(
        await Bun.$`git log -1 --format=%B ${ref}`.cwd(root).quiet().text(),
      ).toContain("Changesets-attribution: 57:" + snapshot);
      original.head.sha = (
        await Bun.$`git rev-parse ${ref}`.cwd(root).quiet().text()
      ).trim();
      const second = await mkdtemp(join(tmpdir(), "version-pr-queued-"));
      try {
        await Bun.$`git clone --local ${root} ${second}`.quiet();
        await expect(
          refreshVersionPr(
            second,
            { ...env, GITHUB_RUN_ID: "58", AST_MCP_ATTRIBUTION: queued },
            request,
            async () => ({ url: "https://proof", receipt: { runId: "42" } }),
          ),
        ).rejects.toThrow("Conflicting release attribution");
        expect(calls.at(-1)).toStartWith("actions/runs/57/jobs?");
        expect(
          (await Bun.$`git rev-parse ${ref}`.cwd(root).quiet().text()).trim(),
        ).toBe(original.head.sha);
      } finally {
        await rm(second, { recursive: true, force: true });
      }
      expect(
        await Bun.$`git diff --cached --name-only`.cwd(root).quiet().text(),
      ).toContain("website/content/docs/releases/1.2.4.mdx");
    } finally {
      await rm(clone, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("only verified main publications can refresh a version PR", async () => {
  const ci = Bun.YAML.parse(
    await Bun.file(
      new URL("../../.github/workflows/ci.yml", import.meta.url),
    ).text(),
  ) as { jobs: Record<string, unknown> };
  expect(ci.jobs["capture-attribution"]).toMatchObject({
    needs: "release",
    if: "${{ needs.release.result == 'success' && github.ref == 'refs/heads/main' && (!inputs.canary_sha || inputs.canary_sha == github.sha) }}",
  });
  expect(ci.jobs["attest-attribution"]).toMatchObject({
    needs: "capture-attribution",
    name: "Attribution ${{ needs.capture-attribution.outputs.digest }}",
  });
  expect(ci.jobs["version-pr"]).toMatchObject({
    needs: ["capture-attribution", "attest-attribution"],
    concurrency: { group: "ast-mcp-version-pr", queue: "max" },
    permissions: {
      contents: "write",
      "pull-requests": "write",
      actions: "write",
    },
    steps: expect.arrayContaining([
      expect.objectContaining({
        run: "bun scripts/release/create-release-pr.ts",
        env: {
          GH_TOKEN: "${{ github.token }}",
          AST_MCP_ATTRIBUTION:
            "${{ needs.capture-attribution.outputs.snapshot }}",
        },
      }),
    ]),
  });
});

test("leave metadata untouched when a newer writer wins rollback", async () => {
  const { run, writes } = fixture(pull, prior, prior, base, "rollback");
  await expect(run()).rejects.toThrow("recovery failed");
  expect(writes).toHaveLength(2);
});
