import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { releaseContext } from "../../scripts/release/context.ts";
import {
  npmEnvironment,
  publishNpmRelease as publishStage,
} from "../../scripts/release/npm-publication.ts";
import { removeTempDirectory } from "../support/temp-directory.ts";

const base = "@mwillbanks/ast-mcp";
const version = "1.2.3";
const sha = "a".repeat(40);
const tree = "d".repeat(40);
const stable = releaseContext("stable", sha, tree, version);
test("historical npm provenance identifies the qualified source without changing the workflow identity or receipt SHA", () => {
  const dispatch = "b".repeat(40);
  const env = {
    GITHUB_SHA: dispatch,
    GITHUB_WORKFLOW_SHA: dispatch,
    GITHUB_WORKFLOW_REF: "owner/repo/.github/workflows/ci.yml@refs/heads/main",
  };
  for (const context of [
    stable,
    releaseContext("canary", sha, tree, "0.0.0-canary-g" + sha),
  ]) {
    expect(npmEnvironment(context, env)).toEqual({ ...env, GITHUB_SHA: sha });
    expect(env.GITHUB_SHA).toBe(dispatch);
  }
});
async function publish(
  args: string[],
  io: Parameters<typeof publishStage>[1],
  context: typeof stable,
  history: ReadonlySet<string>,
  mode: string,
) {
  const run = (env: NodeJS.ProcessEnv) =>
    publishStage(args, io, context, history, mode, env);
  const platforms = await run({ PUBLISH_STAGE: "platforms" });
  const outputs = {
    QUALIFIED_PACKAGES: JSON.stringify(platforms.packages),
    PLATFORM_TAG: platforms.distTag,
  };
  const root = await run({ ...outputs, PUBLISH_STAGE: "root" });
  return run({
    ...outputs,
    PUBLISH_STAGE: "verify",
    ROOT_TAG: root.distTag,
  });
}

function publishNpmRelease(args: string[], io: Parameters<typeof publish>[1]) {
  return publish(args, io, stable, new Set(), "");
}
const targets = [
  "darwin-arm64",
  "linux-arm64",
  "linux-x64",
  "linux-arm64-musl",
  "linux-x64-musl",
  "windows-x64",
];
const scratch: string[] = [];

afterEach(async () => {
  await Promise.all(scratch.splice(0).map(removeTempDirectory));
});

async function releaseFixture(version = stable.version) {
  const tag = "ast-mcp-v" + version;
  const directory = await mkdtemp(path.join(tmpdir(), "ast-mcp-npm-publish-"));
  scratch.push(directory);
  const root = path.join(directory, "ast-mcp.tgz");
  const matrix = path.join(directory, "matrix");
  const platforms = targets.map((target) => ({
    name: base + "-" + target,
    file: path.join(
      matrix,
      "standalone-bun-" + target,
      "ast-mcp-npm-" + target + ".tgz",
    ),
  }));
  const archives = [...platforms, { name: base, file: root }];
  const manifests = new Map<
    string,
    {
      name: string;
      version: string;
      dist: { integrity: string };
    }
  >();
  for (const { name, file } of archives) {
    const bytes = Buffer.from(name + " candidate archive");
    await mkdir(path.dirname(file), { recursive: true });
    await Bun.write(file, bytes);
    await Bun.write(
      file + ".sha256",
      new Bun.CryptoHasher("sha256").update(bytes).digest("hex") +
        "  " +
        path.basename(file) +
        "\n",
    );
    manifests.set(name, {
      name,
      version,
      dist: {
        integrity:
          "sha512-" +
          new Bun.CryptoHasher("sha512").update(bytes).digest("base64"),
      },
    });
  }

  const registry = "https://registry.npmjs.org";
  function packageAt(url: string) {
    const parsed = new URL(url);
    expect(parsed.origin).toBe(registry);
    const [, encoded, actualVersion] = parsed.pathname.split("/");
    expect(actualVersion).toBe(version);
    return decodeURIComponent(encoded!);
  }
  const commands: string[][] = [];
  const queries: string[] = [];
  const visible = new Set<string>();
  let publishCode = 0;
  let deferVisibility = false;
  let registryError: Response | undefined;
  const io = {
    fetch: async (url: string) => {
      if (url.endsWith("/dist-tags")) return Response.json({ latest: version });
      const name = packageAt(url);
      queries.push(name);
      if (registryError) return registryError;
      if (!visible.has(name)) return new Response(null, { status: 404 });
      return Response.json(manifests.get(name));
    },
    publish: async (command: string[]) => {
      commands.push(command);
      const archive = archives.find(
        (candidate) => candidate.file === command[2],
      );
      if (!archive) throw new Error("Unexpected archive");
      if (!deferVisibility) visible.add(archive.name);
      return publishCode;
    },
  };
  return {
    archives,
    args: [tag, root, matrix],
    registry,
    manifests,
    commands,
    queries,
    visible,
    io,
    setPublishCode: (code: number) => {
      publishCode = code;
    },
    deferPublishVisibility: () => {
      deferVisibility = true;
    },
    setRegistryError: (response: Response) => {
      registryError = response;
    },
  };
}

test("publishes exact platform archives before the main package", async () => {
  const fixture = await releaseFixture();
  await publishNpmRelease(fixture.args, fixture.io);
  expect(fixture.commands).toEqual(
    fixture.archives.map(({ file }) => [
      "npm",
      "publish",
      file,
      "--access",
      "public",
      "--tag",
      "latest",
      "--provenance",
      "--ignore-scripts",
      "--registry",
      fixture.registry,
    ]),
  );
  expect(fixture.queries).toEqual(
    Array(3)
      .fill(fixture.archives)
      .flat()
      .map(({ name }) => name),
  );
});

test("starts all platforms together but holds the root until the last upload settles", async () => {
  const fixture = await releaseFixture();
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  const platforms = fixture.archives.slice(0, -1);
  const publication = publishNpmRelease(fixture.args, {
    ...fixture.io,
    publish: async (command) => {
      const result = await fixture.io.publish(command);
      if (fixture.commands.length === platforms.length) started.resolve();
      if (command[2] === platforms[0]!.file) await pending.promise;
      return result;
    },
  });
  await started.promise;
  expect(fixture.commands.map((command) => command[2])).toEqual(
    platforms.map((archive) => archive.file),
  );
  pending.resolve();
  await publication;
  expect(fixture.commands.at(-1)?.[2]).toBe(fixture.archives.at(-1)!.file);
});

test("rejects invalid arguments and a bad platform checksum before registry activity", async () => {
  const fixture = await releaseFixture();
  await expect(
    publishNpmRelease(["bad-tag", ...fixture.args.slice(1)], fixture.io),
  ).rejects.toThrow("Usage: publish-npm.ts");
  const last = fixture.archives[targets.length - 1]!;
  await Bun.write(last.file, "modified after qualification");
  await expect(publishNpmRelease(fixture.args, fixture.io)).rejects.toThrow(
    "Archive checksum mismatch for " + last.name,
  );
  expect(fixture.queries).toEqual([]);
  expect(fixture.commands).toEqual([]);
});

test("reuses exact registry versions and rejects differing digests", async () => {
  const fixture = await releaseFixture();
  for (const { name } of fixture.archives) fixture.visible.add(name);
  await publishNpmRelease(fixture.args, fixture.io);
  expect(fixture.queries).toEqual(
    Array(3)
      .fill(fixture.archives)
      .flat()
      .map(({ name }) => name),
  );
  expect(fixture.commands).toEqual([]);

  const name = fixture.archives[0]!.name;
  fixture.manifests.get(name)!.dist.integrity = "sha512-unexpected";
  await expect(publishNpmRelease(fixture.args, fixture.io)).rejects.toThrow(
    "npm registry artifact mismatch for " + name,
  );
  expect(fixture.commands).toEqual([]);
});

test("fails closed on registry errors and rejects unverified npm exits", async () => {
  const fixture = await releaseFixture();
  fixture.setRegistryError(new Response(null, { status: 503 }));
  await expect(publishNpmRelease(fixture.args, fixture.io)).rejects.toThrow(
    "npm registry returned 503",
  );
  expect(fixture.commands).toEqual([]);

  const failure = await releaseFixture();
  const failedPlatform = failure.archives[0]!;
  failure.deferPublishVisibility();
  await expect(
    publishNpmRelease(failure.args, {
      ...failure.io,
      publish: async (command) => {
        await failure.io.publish(command);
        return command[2] === failedPlatform.file ? 1 : 0;
      },
    }),
  ).rejects.toThrow(`${failedPlatform.name}@${version}`);
  expect(failure.commands.map((command) => command[2])).toEqual(
    failure.archives.slice(0, -1).map(({ file }) => file),
  );
});

test("recognizes matching versions published concurrently despite nonzero npm exits", async () => {
  const fixture = await releaseFixture();
  fixture.setPublishCode(1);
  await publishNpmRelease(fixture.args, fixture.io);
  expect(fixture.commands).toHaveLength(fixture.archives.length);
});

test("checks visibility once per stage and verifies without local archives or publication", async () => {
  const fixture = await releaseFixture();
  const [existing, ...later] = fixture.archives;
  fixture.visible.add(existing!.name);
  fixture.deferPublishVisibility();
  const run = (env: NodeJS.ProcessEnv) =>
    publishStage(fixture.args, fixture.io, stable, new Set(), "", env);
  const platforms = await run({ PUBLISH_STAGE: "platforms" });
  const submitted = later.slice(0, -1).map(({ name }) => name);
  expect(platforms.distTag).toBe("latest");
  expect(fixture.queries).toHaveLength(7);
  const outputs = {
    PLATFORM_TAG: platforms.distTag,
    QUALIFIED_PACKAGES: JSON.stringify(platforms.packages),
  };
  const submitRoot = () => run({ ...outputs, PUBLISH_STAGE: "root" });
  await expect(submitRoot()).rejects.toThrow("npm registry has yet to expose");
  expect(fixture.queries).toHaveLength(14);
  expect(fixture.commands).toHaveLength(5);
  for (const name of submitted) fixture.visible.add(name);
  await removeTempDirectory(fixture.args[2]!);
  const root = await submitRoot();
  expect(root.distTag).toBe("latest");
  expect(fixture.commands).toHaveLength(6);
  await removeTempDirectory(path.dirname(fixture.args[1]!));
  const verify = () =>
    run({
      ...outputs,
      ROOT_TAG: root.distTag,
      PUBLISH_STAGE: "verify",
    });
  await expect(verify()).rejects.toThrow(
    "npm registry has yet to expose " + base,
  );
  fixture.visible.add(base);
  const verified = await verify();
  expect(verified.packages).toEqual(platforms.packages);
  expect(verified.distTag).toBe("latest");
  fixture.manifests.get(base)!.dist.integrity = "sha512-unexpected";
  await expect(verify()).rejects.toThrow(
    "npm registry artifact mismatch for " + base,
  );
  expect(fixture.commands).toHaveLength(6);
});

test("rejects incomplete job outputs or a substituted root before publishing", async () => {
  const fixture = await releaseFixture();
  const run = (env: NodeJS.ProcessEnv) =>
    publishStage(fixture.args, fixture.io, stable, new Set(), "", env);
  await expect(run({})).rejects.toThrow("Invalid publication stage");
  const platforms = await run({ PUBLISH_STAGE: "platforms" });
  const outputs = {
    PUBLISH_STAGE: "root",
    QUALIFIED_PACKAGES: JSON.stringify(platforms.packages),
  };
  await expect(run({ PUBLISH_STAGE: "root" })).rejects.toThrow(
    "Invalid qualified package digests",
  );
  for (const value of [
    undefined,
    "null",
    "{}",
    JSON.stringify([base]),
    "canary",
  ])
    await expect(run({ ...outputs, PLATFORM_TAG: value })).rejects.toThrow(
      "Invalid submission tag",
    );
  const submitted = {
    PLATFORM_TAG: platforms.distTag,
  };
  await expect(
    run({ ...outputs, ...submitted, PUBLISH_STAGE: "verify" }),
  ).rejects.toThrow("Invalid submission tag");
  const other = platforms.packages[fixture.archives[0]!.name]!;
  await expect(
    run({
      ...outputs,
      ...submitted,
      QUALIFIED_PACKAGES: JSON.stringify({
        ...platforms.packages,
        [base]: other,
      }),
    }),
  ).rejects.toThrow("Root archive changed");
  expect(fixture.commands).toHaveLength(6);
});

const snapshot = (id: string) => "0.0.0-canary-g" + id;
const canary = releaseContext("canary", sha, tree, snapshot(sha));

async function canaryFixture(
  tags: (name: string) => Response,
  exposeTags = true,
) {
  const fixture = await releaseFixture(canary.version);
  const io = {
    ...fixture.io,
    fetch: async (url: string) => {
      if (url.endsWith("/dist-tags")) {
        const name = decodeURIComponent(url.split("/").at(-2)!);
        expect(fixture.manifests.has(name)).toBe(true);
        const response = tags(name);
        const command = fixture.commands.find(
          (command) =>
            command[2] ===
            fixture.archives.find((item) => item.name === name)?.file,
        );
        if (!command || !exposeTags) return response;
        const initial = (await response.json()) as Record<string, unknown>;
        return Response.json({
          ...initial,
          [command[command.indexOf("--tag") + 1]!]: canary.version,
        });
      }
      return fixture.io.fetch(url);
    },
  };
  return {
    ...fixture,
    run: (history: string[], mode = "rolling") =>
      publish(fixture.args, io, canary, new Set(history), mode),
  };
}

test("rapid main merges advance canary but delayed retries cannot regress even one platform", async () => {
  const prior = "b".repeat(40);
  const newer = "c".repeat(40);
  for (const advanced of [undefined, base, base + "-linux-x64"]) {
    const fixture = await canaryFixture((name) =>
      Response.json({
        latest: version,
        canary: snapshot(name === advanced ? newer : prior),
      }),
    );
    await fixture.run([sha, prior]);
    expect(fixture.commands).toHaveLength(7);
    for (const command of fixture.commands) {
      expect(command[command.indexOf("--tag") + 1]).toBe(
        advanced ? "canary-" + sha : "canary",
      );
      expect(command).toContain("--provenance");
    }
    await fixture.run([sha, prior]);
    expect(fixture.commands).toHaveLength(7);
  }
});

test("first canary publication and invalid registry states", async () => {
  const first = await canaryFixture(() => Response.json({ latest: version }));
  await expect(first.run([])).rejects.toThrow("Missing canary source history");
  await first.run([sha]);
  expect(first.commands[0]).toContain("canary");
  for (const response of [
    () => Response.json({}),
    () => Response.json({ latest: version, canary: "latest" }),
    () => new Response(null, { status: 503 }),
  ]) {
    const fixture = await canaryFixture(response);
    await expect(fixture.run([sha])).rejects.toThrow("npm");
    expect(fixture.commands).toEqual([]);
  }
});

test("blocks the root when npm accepts platform bytes without exposing the tag", async () => {
  const fixture = await canaryFixture(
    () => Response.json({ latest: version }),
    false,
  );
  await expect(fixture.run([sha])).rejects.toThrow(
    "npm registry has yet to expose",
  );
  await expect(fixture.run([sha])).rejects.toThrow(
    "npm registry has yet to expose",
  );
  expect(fixture.commands).toHaveLength(6);
});

test("a newer reservation protects rolling tags before npm exposes the newer submission", async () => {
  const fixture = await canaryFixture(() => Response.json({ latest: version }));
  await expect(fixture.run([sha], "")).rejects.toThrow(
    "Missing canary reservation",
  );
  expect(fixture.commands).toHaveLength(0);
  await fixture.run([sha], "historical");
  expect(fixture.commands).toHaveLength(7);
  for (const command of fixture.commands)
    expect(command).toContain("canary-" + sha);
});

test("resumes only missing immutable archives at every publication boundary", async () => {
  for (const channel of [stable, canary]) {
    for (let boundary = 1; boundary <= 7; boundary++) {
      const fixture = await releaseFixture(channel.version);
      const missing = fixture.archives[boundary - 1]!;
      const root = fixture.archives.at(-1)!;
      let interrupted = true;
      const run = () =>
        publish(
          fixture.args,
          {
            ...fixture.io,
            fetch: async (url) =>
              url.endsWith("/dist-tags")
                ? Response.json({
                    latest: version,
                    canary: canary.version,
                    ["canary-" + sha]: canary.version,
                  })
                : fixture.io.fetch(url),
            publish: async (command) => {
              if (interrupted && command[2] === missing.file)
                throw new Error("interrupted");
              return fixture.io.publish(command);
            },
          },
          channel,
          new Set([sha]),
          interrupted ? "rolling" : "historical",
        );
      await expect(run()).rejects.toThrow("interrupted");
      expect(fixture.visible.has(missing.name)).toBe(false);
      expect(fixture.visible.has(root.name)).toBe(false);
      const submitted = fixture.commands.length;
      interrupted = false;
      await run();
      expect(
        fixture.commands.slice(submitted).map((command) => command[2]),
      ).toEqual([...new Set([missing.file, root.file])]);
      expect(fixture.commands.map((command) => command[2]).sort()).toEqual(
        fixture.archives.map((archive) => archive.file).sort(),
      );
      for (const command of fixture.commands.slice(submitted))
        expect(command).toContain(
          channel === stable ? "latest" : "canary-" + sha,
        );
    }
  }
});

test("does not regress latest when recovering a partially published stable version", async () => {
  const fixture = await releaseFixture();
  fixture.visible.add(fixture.archives[0]!.name);
  await expect(
    publishNpmRelease(fixture.args, {
      ...fixture.io,
      fetch: async (url) =>
        url.endsWith("/dist-tags")
          ? Response.json({ latest: "1.10.0" })
          : fixture.io.fetch(url),
    }),
  ).rejects.toThrow("newer stable");
  expect(fixture.commands).toEqual([]);
});

test("cannot certify stale stable tags after new or interrupted submissions", async () => {
  for (const existing of [0, 1, 7]) {
    for (const stale of [base, base + "-darwin-arm64"]) {
      const fixture = await releaseFixture();
      for (const { name } of fixture.archives.slice(0, existing))
        fixture.visible.add(name);
      await expect(
        publishNpmRelease(fixture.args, {
          ...fixture.io,
          fetch: async (url) =>
            url.endsWith("/dist-tags")
              ? Response.json({
                  latest:
                    decodeURIComponent(url.split("/").at(-2)!) === stale
                      ? "1.2.2"
                      : version,
                })
              : fixture.io.fetch(url),
        }),
      ).rejects.toThrow(stale + "@" + version);
      if (stale !== base)
        expect(fixture.commands.map((command) => command[2])).not.toContain(
          fixture.args[1],
        );
      if (existing === 7) expect(fixture.commands).toEqual([]);
    }
  }
});

test("historical retries require the SHA tag even after an unrecorded upload", async () => {
  for (const missing of [base, base + "-darwin-arm64"]) {
    const fixture = await canaryFixture(
      (name) =>
        Response.json({
          latest: version,
          ...(name === missing ? {} : { ["canary-" + sha]: canary.version }),
        }),
      false,
    );
    for (const { name } of fixture.archives) fixture.visible.add(name);
    await expect(fixture.run([sha], "historical")).rejects.toThrow(
      missing + "@" + canary.version,
    );
    expect(fixture.commands).toEqual([]);
  }
});

test("failed-job recovery preserves platform upload tags after the rolling tag moves", async () => {
  const fixture = await releaseFixture(canary.version);
  const history = new Set([sha]);
  const io = {
    ...fixture.io,
    fetch: async (url: string) =>
      url.endsWith("/dist-tags")
        ? Response.json({
            latest: version,
            canary: snapshot("c".repeat(40)),
            ["canary-" + sha]: canary.version,
          })
        : fixture.io.fetch(url),
  };
  for (const archive of fixture.archives.slice(0, -1))
    fixture.visible.add(archive.name);
  const packages = Object.fromEntries(
    fixture.archives.map((a) => [
      a.name,
      fixture.manifests.get(a.name)!.dist.integrity,
    ]),
  );
  const env = {
    QUALIFIED_PACKAGES: JSON.stringify(packages),
    PLATFORM_TAG: "canary",
  };
  const root = await publishStage(
    fixture.args,
    io,
    canary,
    history,
    "historical",
    { ...env, PUBLISH_STAGE: "root" },
  );
  expect(root.distTag).toBe("canary-" + sha);
  await publishStage(fixture.args, io, canary, history, "historical", {
    ...env,
    PUBLISH_STAGE: "verify",
    ROOT_TAG: root.distTag,
  });
  expect(fixture.commands).toHaveLength(1);
});
