import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import platforms from "../../bin/npm-platforms.json";
import manifest from "../../package.json";
import { packNpm, verifyArchive } from "../../scripts/build/pack-npm.ts";

async function fixture(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "npm fixture-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function tar(...args: string[]) {
  const result = Bun.spawnSync(["tar", ...args]);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
}

async function unpack(dir: string, archive: string) {
  await verifyArchive(archive);
  tar("-xzf", archive, "-C", dir);
  return Bun.file(path.join(dir, "package", "package.json")).json();
}

test("root archive pins every platform and packs the staged bundle without rerunning scripts", async () => {
  await fixture(async (dir) => {
    const source = path.join(dir, "source");
    await mkdir(source);
    await Bun.write(
      path.join(source, "package.json"),
      JSON.stringify({
        name: manifest.name,
        version: manifest.version,
        optionalDependencies: { original: "1.0.0" },
        scripts: {},
      }),
    );
    const archive = path.join(dir, "root.tgz");
    await packNpm(["root", archive], source, async (stage, pkg) => {
      pkg.scripts = { prepack: "exit 1" };
      await Bun.write(path.join(stage, "bundle.js"), "bundled");
    });
    const pkg = await unpack(dir, archive);
    expect(pkg.optionalDependencies).toEqual({
      original: "1.0.0",
      ...Object.fromEntries(
        Object.keys(platforms).map((key) => [
          manifest.name + "-" + key,
          manifest.version,
        ]),
      ),
    });
    expect(await Bun.file(path.join(dir, "package", "bundle.js")).text()).toBe(
      "bundled",
    );
    expect(await Bun.file(archive + ".sha256").text()).toMatch(
      /^[0-9a-f]{64}\n$/u,
    );
  });
});

test.each([
  ["linux-x64", "ast-mcp", "@lancedb/lancedb-linux-x64-gnu"],
  ["windows-x64", "ast-mcp.exe", "@lancedb/lancedb-win32-x64-msvc"],
] as const)(
  "packages %s with a pinned external Lance addon and other native files intact",
  async (platform, executable, lance) => {
    await fixture(async (dir) => {
      const source = path.join(dir, "standalone");
      const modules = path.join("runtime", "node_modules");
      const addon = path.join(modules, lance, "package.json");
      const version = manifest.optionalDependencies[lance].replace(/^~/u, "");
      await Bun.write(
        path.join(source, addon),
        JSON.stringify({ name: lance, version }),
      );
      await Bun.write(path.join(source, executable), "binary");
      const native = path.join(modules, "other", "parser.node");
      await Bun.write(path.join(source, native), "native");
      const input = path.join(dir, "standalone.tar.gz");
      tar("-czf", input, "-C", source, ".");
      const digest = new Bun.CryptoHasher("sha256")
        .update(await Bun.file(input).arrayBuffer())
        .digest("hex");
      await Bun.write(input + ".sha256", digest + "  standalone.tar.gz\n");
      const archive = path.join(dir, "platform.tgz");
      await packNpm(["platform", archive, platform, input]);
      const pkg = await unpack(dir, archive);
      const metadata = platforms[platform];
      expect(pkg).toMatchObject({
        name: manifest.name + "-" + platform,
        version: manifest.version,
        dependencies: { [lance]: version },
        os: [metadata.os],
        cpu: [metadata.cpu],
      });
      expect(pkg.libc).toEqual(
        "libc" in metadata ? [metadata.libc] : undefined,
      );
      const packed = (file: string) =>
        Bun.file(path.join(dir, "package", file));
      expect(await packed(addon).exists()).toBe(false);
      expect(await packed(native).text()).toBe("native");
      expect(await packed(executable).text()).toBe("binary");
      expect(await packed("LICENSE").text()).toBe(
        await Bun.file(path.resolve(import.meta.dir, "../../LICENSE")).text(),
      );
      expect(await Bun.file(archive + ".sha256").text()).toEndWith(
        "  platform.tgz\n",
      );
    });
  },
);

test("rejects invalid arguments, unknown targets and corrupt inputs before packaging", async () => {
  await expect(packNpm(["root"])).rejects.toThrow("Usage:");
  await expect(
    packNpm(["platform", "out", "unknown", "missing"]),
  ).rejects.toThrow("Unknown standalone npm target");
  await fixture(async (dir) => {
    const input = path.join(dir, "input");
    await Bun.write(input, "invalid");
    await Bun.write(input + ".sha256", "bad");
    await expect(verifyArchive(input)).rejects.toThrow(
      "Invalid archive checksum",
    );
    await Bun.write(input + ".sha256", "0".repeat(64));
    await expect(
      packNpm(["platform", path.join(dir, "out"), "linux-x64", input]),
    ).rejects.toThrow("Checksum mismatch");
  });
});
