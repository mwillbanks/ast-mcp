import { appendFile } from "node:fs/promises";
import { join } from "node:path";

import { validateReleaseVersion } from "./render-release-notes.ts";

export type ReleaseContext = {
  sourceSha: string;
  sourceTree: string;
  version: string;
} & (
  | { channel: "canary"; distributionTag: "canary" }
  | { channel: "stable"; distributionTag: "latest" }
);

export function releaseContext(
  channel: string,
  sourceSha: string,
  sourceTree: string,
  version: string,
): ReleaseContext {
  if (
    ![sourceSha, sourceTree].every(
      (id) => typeof id === "string" && /^[0-9a-f]{40}$/u.test(id),
    )
  )
    throw new Error("Expected immutable release source and tree");
  if (channel === "canary" && version === "0.0.0-canary-g" + sourceSha)
    return {
      channel,
      sourceSha,
      sourceTree,
      version,
      distributionTag: "canary",
    };
  if (channel === "stable")
    return {
      channel,
      sourceSha,
      sourceTree,
      version: validateReleaseVersion(version),
      distributionTag: "latest",
    };
  throw new Error("Invalid release channel or snapshot version");
}

export function parseReleaseContext(input: string): ReleaseContext {
  const { channel, sourceSha, sourceTree, version, distributionTag } =
    JSON.parse(input);
  const context = releaseContext(channel, sourceSha, sourceTree, version);
  if (distributionTag !== context.distributionTag)
    throw new Error("Invalid release distribution tag");
  return context;
}

export async function checkoutContext(
  root: string,
  action: string | undefined,
  env: Record<string, string | undefined>,
) {
  const manifest = Bun.file(join(root, "package.json"));
  const pkg = await manifest.json();
  const sha = (await Bun.$`git rev-parse HEAD`.cwd(root).quiet().text()).trim();
  const tree = (
    await Bun.$`git rev-parse HEAD^{tree}`.cwd(root).quiet().text()
  ).trim();
  if (action === "resolve") {
    const channel = env.RELEASE_CHANNEL ?? "";
    const version =
      channel === "canary"
        ? await (
            await import("./changesets/snapshot.ts")
          ).createCanarySnapshot(root, sha)
        : pkg.version;
    const context = releaseContext(channel, sha, tree, version);
    await appendFile(
      env.GITHUB_OUTPUT!,
      "context=" + JSON.stringify(context) + "\n",
    );
  } else if (action === "apply") {
    const context = parseReleaseContext(env.RELEASE_CONTEXT ?? "");
    if (sha !== context.sourceSha || tree !== context.sourceTree)
      throw new Error("Release checkout mismatch");
    if (context.channel === "canary")
      await Bun.write(
        manifest,
        JSON.stringify({ ...pkg, version: context.version }, null, 2) + "\n",
      );
    else if (pkg.version !== context.version)
      throw new Error("Stable release version mismatch");
  } else throw new Error("Expected resolve or apply");
}

if (import.meta.main)
  await checkoutContext(process.cwd(), Bun.argv[2], process.env);
