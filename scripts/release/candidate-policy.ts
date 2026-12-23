import path from "node:path";

import { parseReleaseContext } from "./context.ts";
import { renderReleaseNotes } from "./render-release-notes.ts";

const tagPattern = /^ast-mcp-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const shaPattern = /^[a-f0-9]{40}$/;
const targets = [
  "darwin-arm64",
  "linux-arm64",
  "linux-x64",
  "linux-arm64-musl",
  "linux-x64-musl",
  "windows-x64",
];

export type CandidateRelease = {
  id: number;
  tag_name: string;
  body?: string | null;
  target_commitish: string;
  draft: boolean;
  prerelease: boolean;
  assets: Array<{ id: number; name: string; digest: string | null }>;
};

export function releaseVersion(tag: string): string {
  if (tag !== tag.trim() || !tagPattern.test(tag))
    throw new Error("Invalid release tag");
  return tag.slice("ast-mcp-v".length);
}

export function legacyRelease(tag: string): boolean {
  return compareVersions(releaseVersion(tag), "0.9.1") <= 0;
}

function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
}

export function previousStable(
  releases: CandidateRelease[],
  tag?: string,
): CandidateRelease {
  const version = tag === undefined ? undefined : releaseVersion(tag);
  const candidates = releases
    .filter(
      (release) =>
        !release.draft &&
        !release.prerelease &&
        tagPattern.test(release.tag_name) &&
        (version === undefined ||
          compareVersions(releaseVersion(release.tag_name), version) < 0),
    )
    .sort((a, b) =>
      compareVersions(releaseVersion(b.tag_name), releaseVersion(a.tag_name)),
    );
  if (!candidates[0]) throw new Error("Previous stable release is missing");
  return candidates[0];
}

export type CandidateIo = {
  executable: string;
  env: Record<string, string | undefined>;
  run: (
    args: string[],
    options?: {
      cwd?: string;
      input?: string;
      outputFile?: string;
      inheritStderr?: boolean;
      timeoutMs?: number;
    },
  ) => Promise<{ code: number; output: string; error: string }>;
  file: (filename: string) => {
    text: () => Promise<string>;
    stream: () => ReadableStream<Uint8Array>;
  };
  withTemporaryDirectory: (
    run: (directory: string) => Promise<void>,
  ) => Promise<void>;
  writeFile: (filename: string, content: string) => Promise<unknown>;
  append: (filename: string, content: string) => Promise<unknown>;
  write: (content: string) => void;
  upload: (
    url: string,
    filename: string,
  ) => Promise<{ ok: boolean; status: number; body: string }>;
};

export async function candidateCommand(
  args: string[],
  io: CandidateIo,
): Promise<void> {
  async function command(args: string[], cwd?: string): Promise<string> {
    const result = await io.run(args, { cwd });
    if (result.code)
      throw new Error(args[0] + " failed: " + result.error.trim());
    return result.output.trim();
  }

  function repository(): string {
    const value = io.env.GITHUB_REPOSITORY ?? "";
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value))
      throw new Error("Invalid GitHub repository");
    return value;
  }

  async function api<T>(
    endpoint: string,
    method = "GET",
    body?: unknown,
  ): Promise<T> {
    const args = ["gh", "api", "--method", method, endpoint];
    if (body !== undefined) args.push("--input", "-");
    const result = await io.run(args, {
      input: body === undefined ? undefined : JSON.stringify(body),
    });
    if (result.code)
      throw new Error("GitHub request failed: " + result.error.trim());
    return (result.output.trim() ? JSON.parse(result.output) : null) as T;
  }

  async function releases(): Promise<CandidateRelease[]> {
    const pages = JSON.parse(
      await command([
        "gh",
        "api",
        "--paginate",
        "--slurp",
        "repos/" + repository() + "/releases?per_page=100",
      ]),
    ) as CandidateRelease[][];
    return pages.flat();
  }

  async function output(values: Record<string, string>): Promise<void> {
    const destination = io.env.GITHUB_OUTPUT;
    if (!destination) throw new Error("GITHUB_OUTPUT is missing");
    for (const [key, value] of Object.entries(values))
      if (!/^[a-z_]+$/.test(key) || /[\r\n]/.test(value))
        throw new Error("Invalid workflow output");
    await io.append(
      destination,
      Object.entries(values)
        .map(([key, value]) => key + "=" + value + "\n")
        .join(""),
    );
  }

  async function tagCommit(tag: string): Promise<string | undefined> {
    releaseVersion(tag);
    const result = await io.run([
      "git",
      "rev-parse",
      "--verify",
      "refs/tags/" + tag + "^{commit}",
    ]);
    return result.code === 0 ? result.output.trim() : undefined;
  }

  async function stableDraft() {
    const context = parseReleaseContext(io.env.RELEASE_CONTEXT ?? "");
    const tag = "ast-mcp-v" + context.version;
    const sha = context.sourceSha;
    if (
      context.channel !== "stable" ||
      io.env.RELEASE_TAG !== tag ||
      io.env.CANDIDATE_SHA !== sha ||
      io.env.GITHUB_REF !== "refs/heads/main"
    )
      throw new Error("Invalid stable release context");
    const matches = (await releases()).filter((item) => item.tag_name === tag);
    if (matches.length > 1) throw new Error("Ambiguous release");
    const release =
      matches[0] ??
      (await api<CandidateRelease>(
        "repos/" + repository() + "/releases",
        "POST",
        {
          name: "ast-mcp " + context.version,
          tag_name: tag,
          target_commitish: sha,
          draft: true,
        },
      ));
    if (
      release.tag_name !== tag ||
      release.target_commitish !== sha ||
      release.prerelease ||
      !Number.isSafeInteger(release.id) ||
      release.id <= 0 ||
      (!matches.length && !release.draft)
    )
      throw new Error("Unexpected stable release identity");
    await output({ release_id: String(release.id) });
  }

  async function identity(): Promise<{
    release: CandidateRelease;
    tag: string;
    sha: string;
  }> {
    const tag = io.env.RELEASE_TAG ?? "";
    const sha = io.env.CANDIDATE_SHA ?? "";
    const id = io.env.RELEASE_ID ?? "";
    releaseVersion(tag);
    if (
      sha.length !== 40 ||
      !shaPattern.test(sha) ||
      !/^[1-9]\d*$/.test(id) ||
      id !== id.trim()
    )
      throw new Error("Invalid candidate identity");
    const release = await api<CandidateRelease>(
      "repos/" + repository() + "/releases/" + id,
    );
    if (
      release.tag_name !== tag ||
      String(release.id) !== id ||
      release.prerelease
    )
      throw new Error("Release identity changed");
    if (release.draft && legacyRelease(tag))
      throw new Error("Legacy draft releases require a new version");
    if (
      !release.draft &&
      (release.target_commitish !== sha || (await tagCommit(tag)) !== sha)
    )
      throw new Error("Published release identity changed");
    if (release.draft && release.target_commitish !== sha)
      throw new Error("Draft target changed");
    return { release, tag, sha };
  }

  async function benchmarkTool(args: string[]): Promise<string> {
    return command([
      io.executable,
      path.join(import.meta.dir, "release-benchmarks.ts"),
      ...args,
    ]);
  }

  async function download(
    release: CandidateRelease,
    name: string,
    destination: string,
  ): Promise<void> {
    const asset = release.assets.find((item) => item.name === name);
    if (!asset?.digest || !/^sha256:[a-f0-9]{64}$/.test(asset.digest))
      throw new Error("Missing checksum-backed release asset " + name);
    const result = await io.run(
      [
        "gh",
        "api",
        "-H",
        "Accept: application/octet-stream",
        "repos/" + repository() + "/releases/assets/" + asset.id,
      ],
      { outputFile: destination },
    );
    if (result.code)
      throw new Error("Release asset download failed: " + result.error.trim());
    const hash = new Bun.CryptoHasher("sha256");
    for await (const chunk of io.file(destination).stream()) hash.update(chunk);
    if ("sha256:" + hash.digest("hex") !== asset.digest)
      throw new Error("Release asset digest mismatch");
  }

  async function libraryCommand(
    archive: string,
    destination: string,
    version: string,
  ): Promise<string> {
    await verifyLocalArchive(archive, false);
    const entries = (await command(["tar", "-tzf", archive])).split("\n");
    if (
      entries.some(
        (entry) =>
          !entry.startsWith("package/") || entry.split("/").includes(".."),
      )
    )
      throw new Error("Unsafe package archive paths");
    for (const required of [
      "package/package.json",
      "package/dist/ast-mcp.js",
    ]) {
      if (entries.filter((entry) => entry === required).length !== 1)
        throw new Error("Expected one " + required);
    }
    await command(["mkdir", "-p", destination]);
    await command(["tar", "-xzf", archive, "-C", destination]);
    const root = path.join(destination, "package");
    const filename = path.join(root, "package.json");
    const manifest = JSON.parse(await io.file(filename).text());
    if (manifest.name !== "@mwillbanks/ast-mcp" || manifest.version !== version)
      throw new Error("Benchmark package identity mismatch");
    // Keep optional native addons, but never resolve platform executables.
    for (const target of targets)
      delete manifest.optionalDependencies?.[manifest.name + "-" + target];
    await io.writeFile(filename, JSON.stringify(manifest));
    await command(
      [io.executable, "install", "--production", "--ignore-scripts"],
      root,
    );
    return JSON.stringify([
      io.executable,
      path.join(root, "dist/ast-mcp.js"),
      "mcp",
      "--shared-stdio",
    ]);
  }

  async function verifyLocalArchive(
    archive: string,
    named = true,
  ): Promise<void> {
    const checksum = (await io.file(archive + ".sha256").text()).trim();
    const match = /^([a-f0-9]{64})(?:\s+\*?([^\r\n]+))?$/.exec(checksum);
    if (
      !match ||
      (named && match[2] !== path.basename(archive)) ||
      (match[2] && match[2] !== path.basename(archive))
    )
      throw new Error("Invalid archive checksum");
    const hash = new Bun.CryptoHasher("sha256");
    for await (const chunk of io.file(archive).stream()) hash.update(chunk);
    if (hash.digest("hex") !== match[1])
      throw new Error("Archive checksum mismatch");
  }

  async function benchmark(packages: string, directory: string): Promise<void> {
    const context = parseReleaseContext(io.env.RELEASE_CONTEXT ?? "");
    if (
      (await command(["git", "rev-parse", "HEAD"])).trim() !== context.sourceSha
    )
      throw new Error("Benchmark checkout mismatch");
    await command(["mkdir", "-p", directory]);
    return io.withTemporaryDirectory((temporary) =>
      measure(
        temporary,
        packages,
        directory,
        "ast-mcp-v" + context.version,
        context.sourceSha,
        context.channel === "canary",
      ),
    );
  }

  async function measure(
    temporary: string,
    packages: string,
    directory: string,
    tag: string,
    sha: string,
    canary: boolean,
  ) {
    const report = path.join(directory, "release-benchmarks.json");
    const previous = previousStable(await releases(), canary ? undefined : tag);
    const previousSha = await tagCommit(previous.tag_name);
    if (!previousSha || previous.target_commitish !== previousSha)
      throw new Error("Previous release target and tag differ");
    const bootstrap = previous.tag_name === "ast-mcp-v0.9.1";
    if (!bootstrap) {
      const previousReport = path.join(
        directory,
        "previous-release-benchmarks.json",
      );
      await download(previous, "release-benchmarks.json", previousReport);
      await benchmarkTool([
        "verify",
        previousReport,
        previous.tag_name,
        previousSha,
      ]);
    }
    const candidateCommand = await libraryCommand(
      path.resolve(packages, "ast-mcp.tgz"),
      path.join(temporary, "candidate"),
      tag.slice("ast-mcp-v".length),
    );
    const args = [
      io.executable,
      path.resolve(import.meta.dir, "../benchmark/shared-runtime-baseline.ts"),
      "--clients=1,4,16",
      "--layout=same,mixed",
      "--workloads=read,write,indexed",
      "--rounds=5",
      "--samples=2",
    ];
    if (bootstrap) args.push("--command=" + candidateCommand);
    else {
      const previousArchive = path.join(temporary, "ast-mcp.tgz");
      await download(previous, "ast-mcp.tgz", previousArchive);
      await download(
        previous,
        "ast-mcp.tgz.sha256",
        previousArchive + ".sha256",
      );
      const baseline = await libraryCommand(
        previousArchive,
        path.join(temporary, "previous"),
        releaseVersion(previous.tag_name),
      );
      args.push("--command=" + baseline);
      args.push("--compare-command=" + candidateCommand);
    }
    const raw = path.join(directory, "raw.json");
    const result = await io.run(args, {
      outputFile: raw,
      timeoutMs: 40 * 60_000,
    });
    if (result.code) {
      const failure =
        "Benchmark workloads failed with exit " +
        result.code +
        "\n\n" +
        result.error.slice(-6000) +
        "\n";
      if (io.env.GITHUB_STEP_SUMMARY)
        await io.append(io.env.GITHUB_STEP_SUMMARY, failure);
      io.write(failure);
      throw new Error("Benchmark workloads failed with exit " + result.code);
    }
    const collection = [
      io.executable,
      path.join(import.meta.dir, "release-benchmarks.ts"),
      "collect",
      raw,
      report,
      tag,
      sha,
      ...(bootstrap ? [] : [previous.tag_name, previousSha]),
    ];
    const collected = await io.run(collection);
    let summary = collected.output;
    const diagnostic = collected.error.trim();
    if (collected.code && diagnostic && !summary.includes(diagnostic))
      summary += "\n" + diagnostic.slice(-6000) + "\n";
    if (io.env.GITHUB_STEP_SUMMARY)
      await io.append(io.env.GITHUB_STEP_SUMMARY, summary);
    io.write(summary);
    if (collected.code) throw new Error("Release benchmark gate failed");
  }

  async function upload(
    release: CandidateRelease,
    filename: string,
  ): Promise<void> {
    const name = path.basename(filename);
    const hash = new Bun.CryptoHasher("sha256");
    for await (const chunk of io.file(filename).stream()) hash.update(chunk);
    const digest = "sha256:" + hash.digest("hex");
    const existing = release.assets.find((asset) => asset.name === name);
    if (existing?.digest === digest) return;
    if (existing) {
      if (!release.draft)
        throw new Error("Published asset differs from qualified artifact");
      await api(
        "repos/" + repository() + "/releases/assets/" + existing.id,
        "DELETE",
      );
    }
    const result = await io.upload(
      "https://uploads.github.com/repos/" +
        repository() +
        "/releases/" +
        release.id +
        "/assets?name=" +
        encodeURIComponent(name),
      filename,
    );
    if (!result.ok)
      throw new Error("Release upload failed with status " + result.status);
    const asset = JSON.parse(result.body) as { digest?: string };
    if (asset.digest !== digest)
      throw new Error("Uploaded release asset digest mismatch");
  }

  async function attach(
    matrix: string,
    report: string,
    rootPackage: string,
  ): Promise<void> {
    const { release, tag, sha } = await identity();
    if (!legacyRelease(tag)) {
      await benchmarkTool(["verify", report, tag, sha]);
      if (!release.draft) return;
    }
    for (const target of targets) {
      const archive = path.join(
        matrix,
        "standalone-bun-" + target,
        "ast-mcp-" + target + ".tar.gz",
      );
      await verifyLocalArchive(archive);
      await upload(release, archive);
      await upload(release, archive + ".sha256");
      if (!legacyRelease(tag)) {
        const npm = path.join(
          matrix,
          "standalone-bun-" + target,
          "ast-mcp-npm-" + target + ".tgz",
        );
        await verifyLocalArchive(npm, false);
        await upload(release, npm);
        await upload(release, npm + ".sha256");
      }
    }
    if (!legacyRelease(tag)) {
      await verifyLocalArchive(rootPackage, false);
      await upload(release, rootPackage);
      await upload(release, rootPackage + ".sha256");
      await upload(release, report);
    }
  }

  async function notes(report: string): Promise<string> {
    const { tag, sha } = await identity();
    const version = releaseVersion(tag);
    const source = await command([
      "git",
      "show",
      sha + ":website/content/docs/releases/" + version + ".mdx",
    ]);
    const authored = renderReleaseNotes(source, version);
    return (
      authored.trimEnd() +
      "\n\n" +
      (await benchmarkTool(["render", report, tag, sha])) +
      "\n"
    );
  }

  async function promote(
    matrix: string,
    report: string,
    rootPackage: string,
  ): Promise<void> {
    const initial = await identity();
    const { tag, sha } = initial;
    if (!legacyRelease(tag)) await benchmarkTool(["verify", report, tag, sha]);
    const body = await notes(report);
    const files: string[] = [];
    const npmFiles = [rootPackage, rootPackage + ".sha256"];
    await verifyLocalArchive(rootPackage, false);
    for (const target of targets) {
      const directory = path.join(matrix, "standalone-bun-" + target);
      const archive = path.join(directory, "ast-mcp-" + target + ".tar.gz");
      const npm = path.join(directory, "ast-mcp-npm-" + target + ".tgz");
      await verifyLocalArchive(archive);
      await verifyLocalArchive(npm, false);
      files.push(archive, archive + ".sha256");
      npmFiles.push(npm, npm + ".sha256");
    }
    files.push(report, ...npmFiles);
    const qualified = new Map<string, string>();
    for (const filename of files) {
      const hash = new Bun.CryptoHasher("sha256");
      for await (const chunk of io.file(filename).stream()) hash.update(chunk);
      qualified.set(path.basename(filename), "sha256:" + hash.digest("hex"));
    }
    const remoteTag = await io.run([
      "gh",
      "api",
      "--include",
      "repos/" + repository() + "/git/ref/tags/" + tag,
    ]);
    const status = /^HTTP\/[\d.]+\s+(\d+)/m.exec(remoteTag.output)?.[1];
    if (status !== "404") {
      if (remoteTag.code || status !== "200")
        throw new Error(
          "Cannot verify remote release tag: " + remoteTag.error.trim(),
        );
      let object = (
        JSON.parse(
          remoteTag.output
            .split(/\r?\n\r?\n/)
            .slice(1)
            .join("\n\n"),
        ) as {
          object: { type: string; sha: string };
        }
      ).object;
      for (let depth = 0; object.type === "tag" && depth < 8; depth++) {
        if (!shaPattern.test(object.sha))
          throw new Error("Invalid remote tag object");
        object = (
          await api<{ object: { type: string; sha: string } }>(
            "repos/" + repository() + "/git/tags/" + object.sha,
          )
        ).object;
      }
      if (object.type !== "commit" || object.sha !== sha)
        throw new Error(
          "Remote release tag differs from the qualified candidate",
        );
    }
    const { release } = await identity();
    if (
      release.draft !== initial.release.draft ||
      release.id !== initial.release.id ||
      release.target_commitish !== initial.release.target_commitish
    )
      throw new Error("Draft release changed before promotion");
    for (const [name, digest] of qualified) {
      const assets = release.assets.filter((asset) => asset.name === name);
      if (!assets.length) {
        if (name === "release-benchmarks.json")
          throw new Error("Release benchmark report is missing");
        if (name.endsWith(".tgz") || name.endsWith(".tgz.sha256"))
          throw new Error("Qualified npm release assets are missing");
        throw new Error("Qualified release assets are missing");
      }
      if (assets.length !== 1 || assets[0]!.digest !== digest)
        throw new Error("Qualified release asset digest mismatch: " + name);
    }
    if (release.assets.length !== qualified.size)
      throw new Error("Unexpected stable release assets");
    if (!release.draft) {
      if (release.body !== body)
        throw new Error("Published release notes mismatch");
      return;
    }
    const published = await api<CandidateRelease>(
      "repos/" + repository() + "/releases/" + release.id,
      "PATCH",
      { target_commitish: sha, body, draft: false },
    );
    if (
      published.draft ||
      published.tag_name !== tag ||
      published.target_commitish !== sha ||
      published.body !== body
    )
      throw new Error(
        "Published release does not match the qualified candidate",
      );
    const commit = await api<{ sha: string }>(
      "repos/" + repository() + "/commits/" + encodeURIComponent(tag),
    );
    if (commit.sha !== sha)
      throw new Error("Published tag does not match the qualified candidate");
  }

  async function publishNotes(report: string): Promise<void> {
    const { release, tag, sha } = await identity();
    if (release.draft) throw new Error("Cannot finalize notes for a draft");
    if (!legacyRelease(tag)) await benchmarkTool(["verify", report, tag, sha]);
    await api(
      "repos/" + repository() + "/actions/workflows/docs.yml/dispatches",
      "POST",
      { ref: "main" },
    );
  }

  const [action, first, second, third, ...extra] = args;
  if (extra.length || (third && action !== "attach" && action !== "promote"))
    throw new Error("Unexpected release candidate arguments");
  switch (action) {
    case "draft":
      if (first || second) throw new Error("draft accepts no arguments");
      return stableDraft();
    case "benchmark":
      if (!first || !second)
        throw new Error("benchmark requires packages and report directory");
      return benchmark(first, second);
    case "attach":
      if (!first || !second || !third)
        throw new Error("attach requires matrix and report and root package");
      return attach(first, second, third);
    case "promote":
      if (!first || !second || !third)
        throw new Error("promote requires matrix and report and root package");
      return promote(first, second, third);
    case "notes":
      if (!first || second) throw new Error("notes requires report");
      return publishNotes(first);
    default:
      throw new Error("Unknown release candidate command");
  }
}
