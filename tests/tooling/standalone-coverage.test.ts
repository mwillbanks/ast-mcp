import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { bundleOnnx } from "../../scripts/build/bundle-onnx.ts";
import {
  buildStandalones,
  standaloneAssetsPlugin,
  standaloneCompileOptions,
  standaloneLancePackage,
  standaloneNativeAssets,
} from "../../scripts/build/standalone.ts";

async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "standalone-test-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("standalone plugin binds host addons and relocates actual runtime anchors", async () => {
  const assets = standaloneNativeAssets(process.cwd());
  const [napi, lance] = assets.native;
  expect(napi.name).toStartWith("@ast-grep/napi-");
  expect(lance.name).toStartWith("@lancedb/lancedb-");
  expect(
    assets.packages.some(({ name }) => name.startsWith("@ast-grep/lang-")),
  ).toBe(true);
  type Hook = (input: {
    path: string;
  }) =>
    | { contents: string; loader: string }
    | Promise<{ contents: string; loader: string }>;
  const hooks = new Map<string, Hook>();
  await standaloneAssetsPlugin(assets).setup({
    onResolve(
      { filter }: { filter: RegExp },
      resolve: (input: { path: string }) => unknown,
    ) {
      for (const name of [
        "@ast-grep/napi",
        lance.name,
        lance.name + "/package.json",
        "libpg-query",
      ]) {
        expect(filter.test(name)).toBe(true);
        expect(resolve({ path: name })).toEqual({
          namespace: "native-sidecar",
          path: name,
        });
      }
    },
    onLoad({ namespace }: { namespace?: string }, hook: Hook) {
      hooks.set(namespace ?? "file", hook);
    },
  } as Bun.PluginBuilder);
  const bridge = hooks.get("native-sidecar")!;
  for (const [name, anchor] of [
    ["@ast-grep/napi", napi.main],
    [lance.name, lance.main],
    [lance.name + "/package.json", "module.exports = metadata;"],
    ["libpg-query", "requireNative(join(runtime"],
  ]) {
    const result = await bridge({ path: name });
    expect(result.loader).toBe("js");
    expect(result.contents).toContain(anchor);
    if (name.startsWith("@lancedb/"))
      expect(result.contents).toContain(lance.version);
  }
  const transform = hooks.get("file")!;
  for (const [file, anchor] of [
    [
      "src/intelligence/parser/language-catalog.ts",
      "standaloneDirname(process.execPath)",
    ],
    [
      "src/intelligence/languages/shared/wasm-assets.ts",
      'join(dirname(process.execPath), "runtime")',
    ],
    [
      "src/skills/index.ts",
      'path.dirname(process.execPath), "runtime", "templates"',
    ],
  ]) {
    const result = await transform({ path: file });
    expect(result.contents).toContain(anchor);
    expect(result.loader).toBe("ts");
  }
  await expect(transform({ path: "package.json" })).rejects.toThrow(
    "asset anchor is missing",
  );
});

test("standalone compile and staging isolate target grammars and roll back build failures", async () => {
  expect(standaloneLancePackage("windows-x64")).toBe(
    "@lancedb/lancedb-win32-x64-msvc",
  );
  expect(() => standaloneLancePackage("unknown")).toThrow("No pinned");
  expect(standaloneCompileOptions("dist", "bun-windows-x64").outfile).toEndWith(
    ".exe",
  );
  expect(standaloneCompileOptions("dist")).not.toHaveProperty("target");
  await fixture(async (root) => {
    const output = path.join(root, "output");
    const grammar = path.join(root, "grammar");
    const parser = "prebuilds/prebuild-Linux-X64/parser.so";
    for (const file of [
      "dist/workers/asset.wasm",
      "dist/workers/stale.js",
      "dist/workers/stale.js.map",
      "templates/skill.md",
      "grammar/" + parser,
      "grammar/prebuilds/other/parser.so",
      "grammar/parser.so",
      "grammar/src/parser.c",
      "grammar/package.json",
    ]) {
      await Bun.write(path.join(root, file), file);
    }
    const stage = async (directory: string) => {
      await Bun.write(path.join(directory, "ast-mcp.js"), "graph");
      await Bun.write(path.join(directory, "workers/parser.js"), "worker");
    };
    const assets = {
      target: "bun-linux-x64" as const,
      native: [],
      packages: [
        { name: "@ast-grep/lang-test", source: grammar },
        { name: "plain", source: path.join(root, "templates") },
      ],
    };
    const build = (success: boolean) =>
      buildStandalones(
        root,
        output,
        ["parser.js"],
        stage,
        assets,
        async (options) => {
          expect(
            options.entrypoints.map((file) => path.basename(file)),
          ).toEqual(["ast-mcp.js", "parser.js"]);
          expect(options.compile).toMatchObject({ target: assets.target });
          return { success, logs: [] };
        },
      );
    await expect(build(false)).rejects.toThrow("ast-mcp build failed");
    expect(await readdir(root)).not.toContain("output");
    await build(true);
    expect(await readdir(output)).toEqual(["runtime"]);
    const runtime = path.join(output, "runtime");
    expect(await Bun.file(path.join(runtime, "graph.js")).text()).toBe("graph");
    expect((await readdir(path.join(runtime, "workers"))).sort()).toEqual([
      "asset.wasm",
      "parser.js",
    ]);
    const installed = path.join(runtime, "node_modules/@ast-grep/lang-test");
    expect((await readdir(installed)).sort()).toEqual([
      "package.json",
      "prebuilds",
    ]);
    expect(await readdir(path.join(installed, "prebuilds"))).toEqual([
      "prebuild-Linux-X64",
    ]);
    expect(await Bun.file(path.join(installed, parser)).text()).toBe(
      "grammar/" + parser,
    );
  });
});

test("ONNX bundle pins dependencies, replaces installer and excludes CUDA binaries", async () => {
  await fixture(async (root) => {
    const input = path.join(root, "input/node_modules/onnxruntime-node");
    const source = path.join(input, "package.json");
    const output = path.join(root, "package");
    const manifest: Parameters<typeof bundleOnnx>[1] = {
      dependencies: {},
      devDependencies: { "onnxruntime-node": "old", "adm-zip": "old" },
      overrides: { "onnxruntime-node": "old" },
      scripts: {},
      bundleDependencies: ["existing"],
    };
    await Bun.write(source, JSON.stringify({ version: "0.0.1" }));
    await expect(bundleOnnx(output, manifest, source)).rejects.toThrow(
      "Update the verified CUDA package",
    );
    await Bun.write(
      source,
      JSON.stringify({
        name: "onnxruntime-node",
        version: "1.31.1",
        scripts: { install: "bad" },
        devDependencies: {},
      }),
    );
    await Bun.write(
      path.join(input, "../adm-zip/package.json"),
      JSON.stringify({ name: "adm-zip", version: "1.2.3" }),
    );
    for (const file of [
      "dist/index.js",
      "README.md",
      "bin/runtime.node",
      "bin/libonnxruntime_providers_cuda.so",
      "bin/libonnxruntime_providers_shared.so",
      "bin/libonnxruntime_providers_tensorrt.so",
      "src/index.ts",
    ])
      await Bun.write(path.join(input, file), file);
    await bundleOnnx(output, manifest, source);
    const installed = path.join(output, "node_modules/onnxruntime-node");
    expect(await readdir(path.join(installed, "bin"))).toEqual([
      "runtime.node",
    ]);
    expect((await readdir(installed)).sort()).toEqual([
      "LICENSE",
      "README.md",
      "ThirdPartyNotices.txt",
      "bin",
      "dist",
      "package.json",
      "script",
    ]);
    expect((await readdir(path.join(installed, "script"))).sort()).toEqual([
      "install.cjs",
      "onnx-cuda.cjs",
    ]);
    expect(await Bun.file(path.join(installed, "package.json")).json()).toEqual(
      {
        name: "onnxruntime-node",
        version: "1.31.1",
        dependencies: { "onnxruntime-common": "1.31.1", "adm-zip": "1.2.3" },
      },
    );
    expect(manifest).toEqual({
      dependencies: { "onnxruntime-node": "1.31.1", "adm-zip": "1.2.3" },
      devDependencies: {},
      overrides: {},
      scripts: {
        postinstall: "node ./node_modules/onnxruntime-node/script/install.cjs",
      },
      bundleDependencies: ["existing", "onnxruntime-node", "adm-zip"],
    });
  });
});
