import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  attributionDigest,
  attributionTrailer,
  captureAttribution,
} from "../../scripts/release/attribution.ts";
import type { Api } from "../../scripts/release/canary-state.ts";
import { generateVersionTree } from "../../scripts/release/create-release-pr.ts";
import { proveCandidate, runProof } from "../../scripts/release/stable.ts";
import {
  formatterFixture,
  frozenFixture,
} from "../support/release-attribution.ts";

test("authenticate the exact generated candidate before merge, after squash or merge, and on later recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "stable-test-"));
  try {
    const file = async (name: string, value: string) =>
      writeFile(join(root, name), value);
    await Promise.all(
      [
        ".github/workflows",
        ".changeset",
        "website/content/docs/releases",
        "scripts/release",
      ].map((dir) => mkdir(join(root, dir), { recursive: true })),
    );
    await file(".github/workflows/canary-reconcile.yml", "cutover");
    await file(
      ".changeset/config.json",
      JSON.stringify({
        baseBranch: "main",
        commit: false,
        changelog: ["../formatter.ts", { repo: "owner/repo" }],
      }),
    );
    await file("formatter.ts", formatterFixture());
    await file(
      "package.json",
      JSON.stringify({
        name: "@mwillbanks/ast-mcp",
        version: "1.0.0",
        packageManager: "bun@" + Bun.version,
        devDependencies: { fixture: "file:./fixture" },
      }),
    );
    await mkdir(join(root, "fixture"));
    await file(
      "fixture/package.json",
      JSON.stringify({ name: "fixture", version: "1.0.0" }),
    );
    await file(".gitattributes", "* text=auto eol=lf\n");
    await file(".gitignore", "node_modules/\n");
    await Bun.$`${process.execPath} install --lockfile-only --ignore-scripts`
      .cwd(root)
      .quiet();
    await file("website/content/docs/releases/1.0.0.mdx", "History.");
    await file("CHANGELOG.md", "# Changelog\n");
    await file(
      ".changeset/bump.md",
      '---\n"@mwillbanks/ast-mcp": patch\n---\nFix handling.\n',
    );
    const git = async (...args: string[]) =>
      (
        await Bun.$`git -c core.hooksPath=/dev/null -c commit.gpgSign=false -c user.name=test -c user.email=test@example.org ${args}`
          .cwd(root)
          .quiet()
          .text()
      ).trim();
    const generator = "scripts/release/create-release-pr.ts";
    const implementation = new URL(
      "../../scripts/release/create-release-pr.ts",
      import.meta.url,
    ).href;
    await file(
      generator,
      `import {generateVersionTree as generate} from ${JSON.stringify(implementation)};
export async function generateVersionTree(root, snapshot) {
  const result = await generate(root,snapshot);
  await Bun.write("base-marker", "generated only at base");
  await Bun.$\`git add base-marker\`;
  return {...result,tree:(await Bun.$\`git write-tree\`.text()).trim()};
}`,
    );
    await git("init", "-b", "main");
    await git("add", "-A");
    await git("commit", "-m", "base");
    const base = await git("rev-parse", "HEAD");
    await git("update-ref", "refs/remotes/origin/main", base);
    const snapshot = await frozenFixture(root);
    const changed = await frozenFixture(root, {
      login: "renamed",
      number: 987,
    });
    expect(changed).not.toBe(snapshot);
    const candidate = await generateVersionTree(root, snapshot);
    const notes = await Bun.file(join(root, "CHANGELOG.md")).text();
    expect(notes).toContain("[#123](https://github.com/owner/repo/pull/123)");
    expect(notes).toContain("[@original](https://github.com/original)");
    expect(notes).toContain("Fix handling.");
    await file("base-marker", "generated only at base");
    await git("add", "base-marker");
    const tree = await git("write-tree");
    candidate!.tree = tree;
    await git("commit", "-m", "candidate");
    const head = await git("rev-parse", "HEAD");
    const repository = "owner/repo";
    const repo = { full_name: repository };
    const open = {
      user: { id: 41898282 },
      base: { ref: "main", repo },
      head: { ref: "chore/changesets-release", sha: head, repo },
      state: "open",
      merged_at: null,
      merge_commit_sha: null,
    };
    let pulls: unknown[] = [open];
    let main = base;
    const message = "release\n\n" + attributionTrailer("42", snapshot);
    const commit = {
      message,
      sha: head,
      tree: { sha: tree },
      parents: [{ sha: base }],
    };
    const request: Api = async (path) => {
      if (path === "git/ref/heads/main") return { object: { sha: main } };
      if (path.startsWith("git/commits/")) return commit;
      if (path.startsWith("git/matching-refs/"))
        return [
          { ref: "refs/heads/chore/changesets-release", object: { sha: head } },
        ];
      if (path === "actions/runs/42")
        return {
          id: 42,
          head_branch: "main",
          head_sha: base,
          repository: repo,
          head_repository: repo,
          event: "push",
          path: ".github/workflows/ci.yml",
        };
      if (path.startsWith("actions/runs/42/jobs?"))
        return {
          jobs: [
            {
              name: "Attribution " + attributionDigest(snapshot),
              conclusion: "success",
              head_sha: base,
            },
          ],
        };
      return pulls;
    };
    const seen: string[] = [];
    const run = (
      sha: string,
      mode: "open" | "auto" | "recover",
      generate?: Parameters<typeof proveCandidate>[6],
    ) =>
      proveCandidate(
        root,
        request,
        repository,
        sha,
        mode,
        async (_api, _repo, context) => seen.push(context.sourceSha),
        generate,
      );
    expect(await run(base, "auto")).toBeUndefined();
    await expect(run("a".repeat(40), "recover")).rejects.toThrow("history");
    expect(await run(head, "open")).toBe(head);
    expect(seen.splice(0)).toEqual([base]);
    expect(await captureAttribution(root, request, repository, base)).toBe(
      snapshot,
    );
    commit.message = attributionTrailer("42", changed);
    await expect(run(head, "open")).rejects.toThrow("Missing verified");
    await expect(
      captureAttribution(root, request, repository, base),
    ).rejects.toThrow("Missing verified");
    commit.message = message;
    await expect(
      run(head, "open", async () => {
        main = head;
        return candidate;
      }),
    ).rejects.toThrow("Stale");
    await expect(run(head, "open")).rejects.toThrow("Stale");
    const squash = await git("commit-tree", tree, "-p", base, "-m", "squash");
    const merge = await git(
      "commit-tree",
      tree,
      "-p",
      base,
      "-p",
      head,
      "-m",
      "merge",
    );
    const merged = {
      ...open,
      state: "closed",
      merged_at: "2026-12-22",
      merge_commit_sha: squash,
    };
    for (const source of [merge, squash]) {
      await git("switch", "--detach", source);
      await git("update-ref", "refs/remotes/origin/main", source);
      pulls = [{ ...merged, merge_commit_sha: source }];
      seen.length = 0;
      expect(await run(source, "auto")).toBe(source);
      expect(seen).toEqual([base, source]);
    }
    await file(generator, 'throw new Error("wrong generator");');
    await file(
      "package.json",
      JSON.stringify({ version: "1.0.1", packageManager: "bun@9.9.9" }),
    );
    await git("add", "-A");
    await git("commit", "-m", "newer main");
    const tip = await git("rev-parse", "HEAD");
    await git("update-ref", "refs/remotes/origin/main", tip);
    expect(await run(tip, "auto")).toBeUndefined();
    const output = join(root, "outputs");
    const env = {
      GITHUB_REPOSITORY: repository,
      GITHUB_SHA: tip,
      GITHUB_REF: "refs/heads/main",
      GITHUB_OUTPUT: output,
      STABLE_SHA: squash,
    };
    await runProof(
      root,
      env,
      request,
      async (_root, _request, _repository, source, mode) => {
        expect(mode).toBe("recover");
        return run(source, mode, async () => candidate);
      },
    );
    expect(await Bun.file(output).text()).toBe("approved=" + squash + "\n");
    await expect(
      runProof(root, { ...env, CANARY_SHA: tip }, request),
    ).rejects.toThrow("checkout");
    await expect(
      runProof(root, { ...env, GITHUB_REF: "refs/heads/other" }, request),
    ).rejects.toThrow("checkout");
    await expect(
      runProof(root, { ...env, GITHUB_SHA: base }, request),
    ).rejects.toThrow("checkout");
    expect(await run(squash, "recover")).toBe(squash);
    await expect(
      proveCandidate(root, request, repository, squash, "recover", async () => {
        throw new Error("missing evidence");
      }),
    ).rejects.toThrow("missing evidence");
    await expect(run(squash, "auto", async () => null)).rejects.toThrow(
      "mismatch",
    );
    commit.tree.sha = base;
    await expect(run(squash, "recover", async () => candidate)).rejects.toThrow(
      "mismatch",
    );
    await expect(
      run(squash, "recover", async () => ({ tree: base, version: "1.0.1" })),
    ).rejects.toThrow("mismatch");
    commit.tree.sha = tree;
    commit.parents = [{ sha: head }];
    await expect(run(squash, "recover")).rejects.toThrow("ancestry");
    for (const overrides of [
      { state: "open" },
      { merged_at: null },
      { merge_commit_sha: head },
      { user: { id: 0 } },
      { base: { ref: "other", repo } },
      { head: { ...open.head, repo: { full_name: "fork/repo" } } },
      { head: { ...open.head, ref: "other" } },
    ]) {
      pulls = [{ ...merged, ...overrides }];
      await expect(run(squash, "auto")).rejects.toThrow("Unauthenticated");
    }
    pulls = Array(100).fill(merged);
    await expect(run(squash, "auto")).rejects.toThrow("Incomplete");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
