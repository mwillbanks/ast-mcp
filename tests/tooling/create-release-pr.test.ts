import { describe, expect, test } from "bun:test";

import {
  astMcpReleaseNotes,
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
]);

function fakeGithub() {
  return {
    async findFilesByExtension(extension: string, prefix?: string) {
      return [...files.keys()]
        .filter(
          (path) =>
            path.endsWith("." + extension) &&
            (!prefix || path.startsWith(prefix)),
        )
        .map((path) => (prefix ? path.slice(prefix.length) : path));
    },
    async getFileContentsOnBranch(path: string) {
      const parsedContent = files.get(path);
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
    expect(() => changelog.updater.updateContent("concurrent edit")).toThrow(
      "changed during generation",
    );
  });
});
