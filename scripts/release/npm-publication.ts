import path from "node:path";

import platforms from "../../bin/npm-platforms.json";
import type { ReleaseContext } from "./context.ts";
import { parseCanaryVersion, validateReleaseVersion } from "./identity.ts";

export const packageName = "@mwillbanks/ast-mcp";
const registry = "https://registry.npmjs.org";

// npm reads GITHUB_SHA for the signed source dependency. The dispatch and
// workflow identity remain those of the trusted runner, even on recovery.
export function npmEnvironment(
  context: ReleaseContext,
  env: NodeJS.ProcessEnv,
) {
  return { ...env, GITHUB_SHA: context.sourceSha };
}

type PublicationIo = {
  fetch: (url: string) => Promise<Response>;
  publish: (command: string[]) => Promise<number>;
  delay: (milliseconds: number) => Promise<void>;
};

type Archive = { name: string; file: string; integrity: string };

async function verifyArchive(name: string, file: string): Promise<Archive> {
  const checksum = (await Bun.file(file + ".sha256").text())
    .trim()
    .split(/\s+/u)[0];
  const sha256 = new Bun.CryptoHasher("sha256");
  const sha512 = new Bun.CryptoHasher("sha512");
  for await (const chunk of Bun.file(file).stream()) {
    sha256.update(chunk);
    sha512.update(chunk);
  }
  if (sha256.digest("hex") !== checksum)
    throw new Error(`Archive checksum mismatch for ${name}`);
  return { name, file, integrity: "sha512-" + sha512.digest("base64") };
}

async function verifyRegistry(
  { name, integrity }: Archive,
  version: string,
  fetchRegistry: PublicationIo["fetch"],
): Promise<boolean> {
  const response = await fetchRegistry(
    `${registry}/${encodeURIComponent(name)}/${version}`,
  );
  if (response.status === 404) return false;
  if (!response.ok)
    throw new Error(
      `npm registry returned ${response.status} for ${name}@${version}`,
    );
  const manifest = (await response.json()) as {
    name?: string;
    version?: string;
    dist?: { integrity?: string };
  };
  if (
    manifest.name !== name ||
    manifest.version !== version ||
    manifest.dist?.integrity !== integrity
  )
    throw new Error(`npm registry artifact mismatch for ${name}@${version}`);
  return true;
}

async function registryTags(
  name: string,
  fetchRegistry: PublicationIo["fetch"],
) {
  const response = await fetchRegistry(
    `${registry}/-/package/${encodeURIComponent(name)}/dist-tags`,
  );
  if (!response.ok)
    throw new Error(`Cannot verify npm tags for ${name}: ${response.status}`);
  const tags = (await response.json()) as Record<string, unknown>;
  if (!tags || typeof tags.latest !== "string")
    throw new Error(`Invalid npm tags for ${name}`);
  return tags;
}

// Called inside the shared release queue. Inspect every package because an
// interrupted newer run may have advanced only a subset of the platform tags.
async function publicationTag(
  archives: Archive[],
  context: ReleaseContext,
  history: ReadonlySet<string>,
  fetchRegistry: PublicationIo["fetch"],
) {
  if (context.channel === "stable") {
    for (const { name } of archives) {
      const latest = validateReleaseVersion(
        (await registryTags(name, fetchRegistry)).latest,
      );
      if (Bun.semver.order(latest, context.version) > 0)
        throw new Error("Cannot supersede a newer stable version for " + name);
    }
    return context.distributionTag;
  }
  if (!history.has(context.sourceSha))
    throw new Error("Missing canary source history");
  const advanced = await Promise.all(
    archives.map(async ({ name }) => {
      const tags = await registryTags(name, fetchRegistry);
      if (tags.canary === undefined) return false;
      const source = parseCanaryVersion(tags.canary);
      if (!source) throw new Error(`Unexpected npm canary for ${name}`);
      return !history.has(source);
    }),
  );
  return advanced.includes(true)
    ? "canary-" + context.sourceSha
    : context.distributionTag;
}

function submit(
  archive: Archive,
  publish: PublicationIo["publish"],
  tag: string,
) {
  return publish([
    "npm",
    "publish",
    path.resolve(archive.file),
    "--access",
    "public",
    "--tag",
    tag,
    "--provenance",
    "--ignore-scripts",
    "--registry",
    registry,
  ]);
}

type Submission = { archive: Archive; exitCode: number };

async function verifyPublished(
  submissions: Submission[],
  version: string,
  io: PublicationIo,
  distTag: string,
): Promise<void> {
  const interval = 20_000;
  const maxWait = 20 * 60_000;
  let pending = submissions;
  for (let waited = 0; pending.length > 0; waited += interval) {
    if (waited > 0) await io.delay(interval);
    const visible = await Promise.all(
      pending.map(async ({ archive }) => {
        if (!(await verifyRegistry(archive, version, io.fetch))) return false;
        return (
          (await registryTags(archive.name, io.fetch))[distTag] === version
        );
      }),
    );
    pending = pending.filter((_, index) => !visible[index]);
    if (waited === maxWait) break;
  }
  if (pending.length > 0) {
    const packages = pending.map(({ archive, exitCode }) =>
      exitCode === 0
        ? `${archive.name}@${version}`
        : `${archive.name}@${version} (npm publish exited ${exitCode})`,
    );
    throw new Error(`npm registry has yet to expose ${packages.join(", ")}`);
  }
}

export async function verifyNpmArchives(rootArchive: string, matrix: string) {
  const root = await verifyArchive(packageName, rootArchive);
  const archives = [];
  for (const target of Object.keys(platforms))
    archives.push(
      await verifyArchive(
        `${packageName}-${target}`,
        path.join(
          matrix,
          `standalone-bun-${target}`,
          `ast-mcp-npm-${target}.tgz`,
        ),
      ),
    );
  archives.push(root);
  return { root, archives };
}

export async function publishNpmRelease(
  args: readonly string[],
  io: PublicationIo,
  context: ReleaseContext,
  history: ReadonlySet<string>,
  mode: string,
): Promise<Record<string, string>> {
  const [tag, rootArchive, matrix] = args;
  if (
    args.length !== 3 ||
    !tag ||
    tag !== "ast-mcp-v" + context.version ||
    !rootArchive ||
    !matrix
  )
    throw new Error(
      "Usage: publish-npm.ts <release-tag> <root-archive> <matrix-directory>",
    );

  const version = tag.slice("ast-mcp-v".length);
  const { root, archives } = await verifyNpmArchives(rootArchive, matrix);
  const existing = await Promise.all(
    archives.map((archive) => verifyRegistry(archive, version, io.fetch)),
  );
  if (
    context.channel === "canary" &&
    mode !== "rolling" &&
    mode !== "historical"
  )
    throw new Error("Missing canary reservation");
  const distTag =
    context.channel === "canary" && mode === "historical"
      ? "canary-" + context.sourceSha
      : await publicationTag(archives, context, history, io.fetch);
  async function publishArchive(
    archive: Archive,
    index: number,
  ): Promise<Submission | undefined> {
    if (!existing[index])
      return { archive, exitCode: await submit(archive, io.publish, distTag) };
    console.log(`Verified existing ${archive.name}@${version}`);
    // Historical versions may originally have held the rolling tag.
    return distTag === context.distributionTag
      ? { archive, exitCode: 0 }
      : undefined;
  }

  // Drain every platform upload even if one fails to launch. Verify all
  // platform bytes and tags before exposing the root package.
  const uploads = await Promise.allSettled(
    archives.slice(0, -1).map(publishArchive),
  );
  const submissions: Submission[] = [];
  for (const result of uploads) {
    if (result.status === "rejected") throw result.reason;
    if (result.value) submissions.push(result.value);
  }
  await verifyPublished(submissions, version, io, distTag);
  const main = await publishArchive(root, archives.length - 1);
  if (main) await verifyPublished([main], version, io, distTag);
  return Object.fromEntries(
    archives.map(({ name, integrity }) => [name, integrity]),
  );
}
