import { describe, expect, spyOn, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GitHub, Manifest } from "release-please";

import {
  astMcpReleaseNotes,
  createReleasePullRequests,
  emptyReleaseDraft,
} from "../../scripts/release/create-release-pr.ts";
import {
  releaseChangelog,
  releaseDraft,
  releasePage,
} from "../../scripts/release/prepare-release-content.ts";

const files = new Map([
  [
    releaseChangelog,
    "# Changelog\n\n## NEXT_RELEASE\n\n- entry\n\n## 0.9.3\n\n- old\n",
  ],
  [
    releaseDraft,
    "---\ntitle: NEXT_RELEASE\ndescription: Draft notes.\n---\n\n## NEXT_RELEASE\n\nNotes.\n",
  ],
  ["README.md", "Available since NEXT_RELEASE.\n"],
  [
    "website/content/docs/reference/configuration.mdx",
    "Available since NEXT_RELEASE.\n",
  ],
  [
    "website/content/docs/reference/table.mdx",
    "| Version | Notes |\n| --- | --- |\n| NEXT_RELEASE | x |\n",
  ],
]);

function fakeGithub(
  source: ReadonlyMap<string, string> = files,
  growOnSecondEnumerate = false,
) {
  let globCalls = 0;
  return {
    async findFilesByGlob(_glob: string, prefix?: string) {
      globCalls++;
      const found = [...source.keys()]
        .filter((path) => !prefix || path.startsWith(prefix))
        .map((path) => (prefix ? path.slice(prefix.length) : path));
      if (growOnSecondEnumerate && globCalls === 3) found.push("new.md");
      return found;
    },
    async getFileContentsOnBranch(path: string) {
      const parsedContent = source.get(path);
      if (parsedContent === undefined) throw new Error("missing: " + path);
      return { parsedContent };
    },
  };
}

describe("release PR plugin", () => {
  test("always updates open release PRs when only release notes change", async () => {
    const config = await Bun.file(
      new URL("../../release-please-config.json", import.meta.url),
    ).json();
    expect(config["always-update"]).toBe(true);
  });

  test("stamps changelog, docs, and version page and resets the draft", async () => {
    const plugin = astMcpReleaseNotes()({
      github: fakeGithub() as never,
      targetBranch: "main",
      repositoryConfig: {} as never,
      logger: undefined as never,
    } as never);
    const pullRequest = {
      version: { toString: () => "0.10.0" },
      updates: [] as Array<{
        path: string;
        createIfMissing: boolean;
        updater: { updateContent: (previous?: string) => string };
      }>,
    };
    await plugin.run([{ path: ".", pullRequest }] as unknown as Parameters<
      typeof plugin.run
    >[0]);

    const byPath = new Map(
      pullRequest.updates.map((update) => [update.path, update]),
    );
    const changelog = byPath.get(releaseChangelog)!;
    expect(changelog.createIfMissing).toBe(false);
    const stamped = changelog.updater.updateContent(
      files.get(releaseChangelog),
    );
    expect(stamped).toStartWith("# Changelog\n\n## NEXT_RELEASE\n\n## 0.10.0");
    expect(stamped).toContain("- entry");
    expect(stamped).not.toContain("NEXT_RELEASE\n\n- entry");

    const page = byPath.get(releasePage("0.10.0"))!;
    expect(page.createIfMissing).toBe(true);
    const pageContent = page.updater.updateContent(undefined);
    expect(pageContent).toContain("title: 0.10.0");
    expect(pageContent).not.toContain("NEXT_RELEASE");

    expect(
      byPath.get(releaseDraft)?.updater.updateContent(files.get(releaseDraft)),
    ).toBe(emptyReleaseDraft);
    expect(
      byPath.get("README.md")?.updater.updateContent(files.get("README.md")),
    ).toBe("Available since 0.10.0.\n");
    expect(
      byPath
        .get("website/content/docs/reference/configuration.mdx")
        ?.updater.updateContent(
          files.get("website/content/docs/reference/configuration.mdx"),
        ),
    ).toBe("Available since 0.10.0.\n");
    expect(
      byPath
        .get("website/content/docs/reference/table.mdx")
        ?.updater.updateContent(
          files.get("website/content/docs/reference/table.mdx"),
        ),
    ).toBe("| Version | Notes |\n| ------- | ----- |\n| 0.10.0  | x     |\n");
    expect(() => changelog.updater.updateContent("concurrent edit")).toThrow(
      "changed during generation",
    );
  });
  test("tolerates an absent draft on an already stamped candidate", async () => {
    const stamped = new Map<string, string>([
      [releaseChangelog, "# Changelog\n\n## 0.10.0\n\n- entry\n"],
      [releasePage("0.10.0"), "---\ntitle: 0.10.0\n---\n\nNotes.\n"],
      ["README.md", "Available since 0.10.0.\n"],
    ]);
    const plugin = astMcpReleaseNotes()({
      github: fakeGithub(stamped) as never,
      targetBranch: "main",
      repositoryConfig: {} as never,
      logger: undefined as never,
    } as never);
    const pullRequest = {
      version: { toString: () => "0.10.0" },
      updates: [] as Array<{ path: string }>,
    };
    await plugin.run([{ path: ".", pullRequest }] as unknown as Parameters<
      typeof plugin.run
    >[0]);
    expect(pullRequest.updates.map((update) => update.path)).not.toContain(
      releaseDraft,
    );
  });

  test("propagates missing non-draft files", async () => {
    const incomplete = new Map(files);
    incomplete.delete("README.md");
    const plugin = astMcpReleaseNotes()({
      github: fakeGithub(incomplete) as never,
      targetBranch: "main",
      repositoryConfig: {} as never,
      logger: undefined as never,
    } as never);
    const pullRequest = {
      version: { toString: () => "0.10.0" },
      updates: [] as Array<{ path: string }>,
    };
    await expect(
      plugin.run([{ path: ".", pullRequest }] as unknown as Parameters<
        typeof plugin.run
      >[0]),
    ).rejects.toThrow("missing: README.md");
  });
  test("rejects when the base gains a release input during generation", async () => {
    const plugin = astMcpReleaseNotes()({
      github: fakeGithub(files, true) as never,
      targetBranch: "main",
      repositoryConfig: {} as never,
      logger: undefined as never,
    } as never);
    const pullRequest = {
      version: { toString: () => "0.10.0" },
      updates: [] as Array<{ path: string }>,
    };
    await expect(
      plugin.run([{ path: ".", pullRequest }] as unknown as Parameters<
        typeof plugin.run
      >[0]),
    ).rejects.toThrow("Release base changed during generation");
  });
  test("createReleasePullRequests requires repository credentials", async () => {
    await expect(createReleasePullRequests({})).rejects.toThrow(
      "Set GITHUB_REPOSITORY and RELEASE_PLEASE_TOKEN",
    );
  });

  test("createReleasePullRequests writes release PR outputs", async () => {
    const create = spyOn(GitHub, "create").mockResolvedValue({
      repository: { defaultBranch: "main" },
    } as never);
    const fromManifest = spyOn(Manifest, "fromManifest").mockResolvedValue({
      createPullRequests: async () => [
        {
          headBranchName: "release-please--branches--main--components--ast-mcp",
          number: 99,
        },
        undefined,
        { headBranchName: "other-branch", number: 7 },
      ],
    } as never);
    const output = join(
      tmpdir(),
      "ast-mcp-create-release-pr-" + process.pid + ".out",
    );
    try {
      await createReleasePullRequests({
        GITHUB_REPOSITORY: "mwillbanks/ast-mcp",
        RELEASE_PLEASE_TOKEN: "token",
        GITHUB_OUTPUT: output,
      });
      expect(await Bun.file(output).text()).toBe(
        'prs_created=true\nprs=[{"number":99}]\n',
      );
      await createReleasePullRequests({
        GITHUB_REPOSITORY: "mwillbanks/ast-mcp",
        RELEASE_PLEASE_TOKEN: "token",
      });
    } finally {
      create.mockRestore();
      fromManifest.mockRestore();
      await rm(output, { force: true });
    }
  });
});
