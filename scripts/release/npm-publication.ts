import path from "node:path";

import platforms from "../../bin/npm-platforms.json";
import type { ReleaseContext } from "./context.ts";
import { parseCanaryVersion, validateReleaseVersion } from "./identity.ts";

export const packageName = "@mwillbanks/ast-mcp";
const registry = "https://registry.npmjs.org";
const platformNames = Object.keys(platforms).map(
  (target) => packageName + "-" + target,
);
const names = [...platformNames, packageName];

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
};

type Package = { name: string; integrity: string };
type Archive = Package & { file: string };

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
  { name, integrity }: Package,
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
function publicationTag(
  statuses: { name: string; tags: Record<string, unknown> }[],
  context: ReleaseContext,
  history: ReadonlySet<string>,
  mode: string,
) {
  if (context.channel === "stable") {
    for (const { name, tags } of statuses) {
      const latest = validateReleaseVersion(tags.latest);
      if (Bun.semver.order(latest, context.version) > 0)
        throw new Error("Cannot supersede a newer stable version for " + name);
    }
    return context.distributionTag;
  }
  if (mode === "historical") return "canary-" + context.sourceSha;
  if (!history.has(context.sourceSha))
    throw new Error("Missing canary source history");
  const advanced = statuses.map(({ name, tags }) => {
    if (tags.canary === undefined) return false;
    const source = parseCanaryVersion(tags.canary);
    if (!source) throw new Error(`Unexpected npm canary for ${name}`);
    return !history.has(source);
  });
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

// These values come exclusively from earlier jobs in the same release run.
// A missing job output must not be mistaken for an empty historical upload.
function submittedNames(value: string | undefined, allowed: string[]) {
  const names: unknown = JSON.parse(value || "null");
  if (
    !Array.isArray(names) ||
    names.some((name) => !allowed.includes(name)) ||
    new Set(names).size !== names.length
  )
    throw new Error("Invalid submitted packages");
  return names as string[];
}

async function stageArchives(
  stage: "platforms" | "root" | "verify",
  rootArchive: string,
  matrix: string,
  env: NodeJS.ProcessEnv,
) {
  if (stage === "platforms") {
    const { archives } = await verifyNpmArchives(rootArchive, matrix);
    return {
      packages: Object.fromEntries(
        archives.map(({ name, integrity }) => [name, integrity]),
      ),
      uploads: archives.filter(({ name }) => name !== packageName),
      submitted: [],
    };
  }
  const packages: Record<string, string> = JSON.parse(
    env.QUALIFIED_PACKAGES || "null",
  );
  if (
    !packages ||
    Object.keys(packages).length !== names.length ||
    names.some(
      (name) =>
        typeof packages[name] !== "string" ||
        !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(packages[name]!),
    )
  )
    throw new Error("Invalid qualified package digests");
  const submitted = submittedNames(env.PUBLISHED_PLATFORMS, platformNames);
  if (stage === "verify") {
    submitted.push(...submittedNames(env.PUBLISHED_ROOT, [packageName]));
    return { packages, uploads: [], submitted };
  }
  const root = await verifyArchive(packageName, rootArchive);
  if (root.integrity !== packages[packageName])
    throw new Error("Root archive changed after qualification");
  return { packages, uploads: [root], submitted };
}

export async function publishNpmRelease(
  args: readonly string[],
  io: PublicationIo,
  context: ReleaseContext,
  history: ReadonlySet<string>,
  mode: string,
  env: NodeJS.ProcessEnv,
) {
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

  const stage = env.PUBLISH_STAGE;
  if (stage !== "platforms" && stage !== "root" && stage !== "verify")
    throw new Error("Invalid publication stage");
  if (
    context.channel === "canary" &&
    mode !== "rolling" &&
    mode !== "historical"
  )
    throw new Error("Missing canary reservation");

  const { version } = context;
  const { packages, uploads, submitted } = await stageArchives(
    stage,
    rootArchive,
    matrix,
    env,
  );
  const statuses = await Promise.all(
    names.map(async (name) => {
      const [visible, tags] = await Promise.all([
        verifyRegistry({ name, integrity: packages[name]! }, version, io.fetch),
        registryTags(name, io.fetch),
      ]);
      return { name, visible, tags };
    }),
  );
  const distTag = publicationTag(statuses, context, history, mode);

  // GitHub delays downstream jobs outside a runner. Check visibility once;
  // only historical archives predating this run may lack the per-SHA tag.
  for (const { name, visible, tags } of statuses) {
    if (stage === "platforms" || (stage === "root" && name === packageName))
      continue;
    const requireTag =
      distTag === context.distributionTag || submitted.includes(name);
    if (!visible || (requireTag && tags[distTag] !== version))
      throw new Error(
        `npm registry has yet to expose ${name}@${version} under ${distTag}`,
      );
  }
  const missing = uploads.filter(
    (archive) =>
      !statuses.some(({ name, visible }) => name === archive.name && visible),
  );
  const results = await Promise.allSettled(
    missing.map(async (archive) => {
      const code = await submit(archive, io.publish, distTag);
      // An immutable version can have been accepted despite a CLI failure.
      // Only the downstream digest and tag checks can certify publication.
      if (code !== 0)
        console.warn(`${archive.name}@${version} (npm publish exited ${code})`);
    }),
  );
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
  return { packages, submitted: missing.map(({ name }) => name) };
}
