import {
  GitHub,
  Manifest,
  registerPlugin,
  type PluginBuilder,
} from "release-please";
import { ManifestPlugin } from "release-please/build/src/plugin.js";

import {
  formatReleaseChangelog,
  formatReleaseFile,
} from "./dispatch-release-ci.ts";
import {
  isReleaseInput,
  prepareReleaseContent,
  releaseChangelog,
  releaseDraft,
  releaseManifest,
} from "./prepare-release-content.ts";

/**
 * The draft file cannot be deleted through plugin
 * updates (an empty update is a no-op), so the stamped release PR
 * resets it to this skeleton for the next cycle instead.
 */
export const emptyReleaseDraft = [
  "---",
  "title: NEXT_RELEASE",
  "description: Unreleased changes for the next ast-mcp release.",
  "---",
  "",
  "## NEXT_RELEASE",
  "",
  "Add unreleased entries here before the next release.",
  "",
].join("\n");

const docsPrefixes = ["website/content/docs/", "docs/"];

function withFreshNextReleaseSection(content: string): string {
  const title = /^# [^\n]*\n/.exec(content);
  if (!title) return "## NEXT_RELEASE\n\n" + content;
  return title[0] + "\n## NEXT_RELEASE\n" + content.slice(title[0].length);
}
export function astMcpReleaseNotes(): PluginBuilder {
  return ({ github, targetBranch, repositoryConfig, logger }) =>
    new (class extends ManifestPlugin {
      override async run(candidates: Parameters<ManifestPlugin["run"]>[0]) {
        for (const { path, pullRequest } of candidates) {
          if (path !== "." || !pullRequest.version) continue;

          const version = pullRequest.version.toString();
          const files = new Map<string, string>();
          files.set(releaseManifest, JSON.stringify({ ".": version }));
          const enumerate = async (): Promise<Set<string>> => {
            const paths = new Set([
              releaseChangelog,
              releaseDraft,
              "README.md",
            ]);
            for (const prefix of docsPrefixes) {
              const found = await github.findFilesByGlob("**/*", prefix);
              for (const relativePath of found) {
                const filePath = prefix + relativePath;
                if (isReleaseInput(filePath)) paths.add(filePath);
              }
            }
            return paths;
          };
          const candidatePaths = await enumerate();
          for (const filePath of candidatePaths) {
            try {
              const { parsedContent } = await github.getFileContentsOnBranch(
                filePath,
                targetBranch,
              );
              files.set(filePath, parsedContent);
            } catch (error) {
              if (filePath === releaseDraft) continue;
              throw error;
            }
          }

          const changes = await prepareReleaseContent(
            files,
            formatReleaseChangelog,
          );
          const rechecked = await enumerate();
          if (
            rechecked.size !== candidatePaths.size ||
            [...rechecked].some((filePath) => !candidatePaths.has(filePath))
          ) {
            throw new Error(
              "Release base changed during generation; retry the release workflow",
            );
          }
          const guarded = (
            filePath: string,
            previous: string | undefined,
            content: string,
          ) => ({
            path: filePath,
            createIfMissing: previous === undefined,
            updater: {
              updateContent(current: string | undefined) {
                if (current !== previous) {
                  throw new Error(
                    "The release draft changed during generation: " + filePath,
                  );
                }
                return content;
              },
            },
          });
          const updates = [];
          for (const [filePath, content] of changes.additions) {
            const stamped =
              filePath === releaseChangelog
                ? withFreshNextReleaseSection(content)
                : await formatReleaseFile(filePath, content);
            updates.push(guarded(filePath, files.get(filePath), stamped));
          }
          for (const filePath of changes.deletions) {
            updates.push(
              guarded(
                filePath,
                files.get(filePath),
                await formatReleaseFile(filePath, emptyReleaseDraft),
              ),
            );
          }
          pullRequest.updates.push(...updates);
        }
        return candidates;
      }
    })(github, targetBranch, repositoryConfig, logger);
}

export async function createReleasePullRequests(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const [owner, repo] = env.GITHUB_REPOSITORY?.split("/") ?? [];
  const token = env.RELEASE_PLEASE_TOKEN ?? env.GH_TOKEN;
  if (!owner || !repo || !token) {
    throw new Error("Set GITHUB_REPOSITORY and RELEASE_PLEASE_TOKEN");
  }

  const github = await GitHub.create({ owner, repo, token });
  const plugin = "ast-mcp-release-notes";
  registerPlugin(plugin, astMcpReleaseNotes());
  const manifest = await Manifest.fromManifest(
    github,
    github.repository.defaultBranch,
    undefined,
    undefined,
    {
      plugins: [plugin],
      alwaysUpdate: true,
    },
  );
  const pullRequests = (await manifest.createPullRequests()).filter(
    (pullRequest) => pullRequest !== undefined,
  );
  const releasePrs = pullRequests.filter((pullRequest) =>
    pullRequest.headBranchName.startsWith("release-please--"),
  );
  if (env.GITHUB_OUTPUT) {
    await Bun.write(
      env.GITHUB_OUTPUT,
      "prs_created=" +
        String(releasePrs.length > 0) +
        "\n" +
        "prs=" +
        JSON.stringify(
          releasePrs.map((pullRequest) => ({ number: pullRequest.number })),
        ) +
        "\n",
    );
  }
}

if (import.meta.main) await createReleasePullRequests();
