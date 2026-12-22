import { access, cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

import type { BunPlugin } from "bun";

const requirePackage = createRequire(import.meta.url);

// PostHog's optional email renderer is only loaded by its email API.
export const optionalExternals = ["@react-email/render"];

const targets = {
  "bun-darwin-arm64": ["darwin-arm64", "macOS-ARM64"],
  "bun-linux-x64": ["linux-x64-gnu", "Linux-X64"],
  "bun-linux-arm64": ["linux-arm64-gnu", "Linux-ARM64"],
  "bun-linux-x64-musl": ["linux-x64-musl", "Linux-X64"],
  "bun-linux-arm64-musl": ["linux-arm64-musl", "Linux-ARM64"],
  "bun-windows-x64": ["win32-x64-msvc", "Windows-X64"],
  "bun-windows-arm64": ["win32-arm64-msvc", "Windows-ARM64"],
} as const satisfies Partial<
  Record<Bun.Build.CompileTarget, readonly [string, string]>
>;

type StandaloneTarget = keyof typeof targets;

export function standaloneTarget(value: string): StandaloneTarget {
  if (!Object.hasOwn(targets, value))
    throw new Error("No pinned AST-MCP native asset set for " + value);
  return value as StandaloneTarget;
}

export function standaloneLancePackage(platform: string) {
  return "@lancedb/lancedb-" + targets[standaloneTarget("bun-" + platform)][0];
}

export function standaloneNativeAssets(
  root: string,
  target?: StandaloneTarget,
  nativeRoot = root,
) {
  const requireNative = createRequire(path.join(nativeRoot, "package.json"));
  const manifest = requirePackage(path.join(root, "package.json")) as {
    dependencies: Record<string, string>;
    optionalDependencies: Record<string, string>;
  };
  const napi = requirePackage("@ast-grep/napi/package.json") as {
    optionalDependencies: Record<string, string>;
  };
  const lance = requirePackage("@lancedb/lancedb/package.json") as {
    optionalDependencies: Record<string, string>;
  };
  const candidates = {
    ...napi.optionalDependencies,
    ...Object.fromEntries(
      Object.keys(manifest.optionalDependencies)
        .filter((name) => name.startsWith("@lancedb/lancedb-"))
        .map((name) => [name, lance.optionalDependencies[name]]),
    ),
  };
  const suffix = target && targets[target][0];
  const native = ["@ast-grep/napi-", "@lancedb/lancedb-"].map((family) => {
    const name = suffix
      ? family + suffix
      : Object.keys(candidates).find((entry) => {
          if (!entry.startsWith(family + process.platform + "-" + process.arch))
            return false;
          try {
            requireNative.resolve(entry + "/package.json");
            return true;
          } catch {
            return false;
          }
        });
    if (!name || !candidates[name])
      throw new Error("Missing pinned native addon for " + family);
    const resolved = requireNative.resolve(name + "/package.json");
    const addon = requireNative(resolved) as {
      name: string;
      main: string;
      version: string;
    };
    const range = manifest.optionalDependencies[name];
    if (
      addon.name !== name ||
      addon.version !== candidates[name] ||
      (range !== undefined && !Bun.semver.satisfies(addon.version, range))
    )
      throw new Error(
        "Native addon does not match its JavaScript package version: " + name,
      );
    return {
      name,
      source: path.dirname(resolved),
      main: addon.main,
      version: addon.version,
    };
  });
  const packages = [
    ...Object.keys(manifest.dependencies).filter((name) =>
      name.startsWith("@ast-grep/lang-"),
    ),
    "@ast-grep/napi",
    "@ast-grep/setup-lang",
    "@pgsql/types",
    "libpg-query",
  ].map((name) => ({
    name,
    source: path.dirname(requirePackage.resolve(name + "/package.json")),
  }));
  return { native, packages, target };
}

type NativeAssets = ReturnType<typeof standaloneNativeAssets>;

function nativeBridge(name: string, assets: NativeAssets): string {
  const addon =
    name === "@ast-grep/napi"
      ? assets.native[0]
      : assets.native.find((entry) => entry.name === name);
  const lance = assets.native.find((entry) =>
    entry.name.startsWith("@lancedb/"),
  );
  if (lance && (name === lance.name || name === lance.name + "/package.json")) {
    // Standalone archives carry this package in runtime/node_modules. npm
    // resolves the same pinned dependency from its own installation tree.
    return [
      'import { createRequire } from "node:module";',
      'import { dirname, join } from "node:path";',
      'const requireNative = createRequire(join(dirname(process.execPath), "runtime", "package.json"));',
      `const manifest = requireNative.resolve(${JSON.stringify(lance.name + "/package.json")});`,
      "const metadata = requireNative(manifest);",
      `if (metadata.name !== ${JSON.stringify(lance.name)} || metadata.version !== ${JSON.stringify(lance.version)}) throw new Error("Mismatched LanceDB native package");`,
      name === lance.name
        ? `process.dlopen(module, join(dirname(manifest), ${JSON.stringify(lance.main)}));`
        : "module.exports = metadata;",
    ].join("\n");
  }
  if (addon) {
    return [
      'import { dirname, join } from "node:path";',
      "const binding = { exports: {} };",
      `process.dlopen(binding, join(dirname(process.execPath), "runtime", "node_modules", ${JSON.stringify(addon.name)}, ${JSON.stringify(addon.main)}));`,
      "module.exports = binding.exports;",
    ].join("\n");
  }
  return [
    'import { createRequire } from "node:module";',
    'import { dirname, join } from "node:path";',
    'const runtime = join(dirname(process.execPath), "runtime");',
    'const requireNative = createRequire(join(runtime, "package.json"));',
    `module.exports = requireNative(join(runtime, "node_modules", ${JSON.stringify(name)}));`,
  ].join("\n");
}

export function standaloneAssetsPlugin(assets: NativeAssets): BunPlugin {
  return {
    name: "standalone-assets",
    setup(build) {
      build.onResolve(
        {
          filter:
            /^(?:libpg-query|@ast-grep\/napi(?:\/package\.json)?|@lancedb\/lancedb-[^/]+(?:\/package\.json)?)$/,
        },
        ({ path: name }) => ({ path: name, namespace: "native-sidecar" }),
      );
      build.onLoad(
        { filter: /.*/, namespace: "native-sidecar" },
        ({ path: name }) => ({
          contents: nativeBridge(name, assets),
          loader: "js",
        }),
      );
      build.onLoad(
        { filter: /(?:language-catalog|wasm-assets|skills[\\/]index)\.ts$/ },
        async ({ path: filePath }) => {
          const source = await Bun.file(filePath).text();
          const resolved = source
            .replace(
              "const requireGrammar = createRequire(import.meta.url);",
              'const requireGrammar = createRequire(standaloneJoin(standaloneDirname(process.execPath), "runtime", "package.json"));',
            )
            .replace(
              "const moduleDirectory = dirname(fileURLToPath(import.meta.url));",
              'const moduleDirectory = join(dirname(process.execPath), "runtime");',
            )
            .replace(
              /export const bundledSkillRoot = path\.resolve\([\s\S]*?\n\);/,
              'export const bundledSkillRoot = path.join(path.dirname(process.execPath), "runtime", "templates", "skills", "ast-mcp");',
            );
          if (resolved === source)
            throw new Error(
              `Standalone asset anchor is missing from ${filePath}`,
            );
          return {
            contents: filePath.endsWith("language-catalog.ts")
              ? `import { dirname as standaloneDirname, join as standaloneJoin } from "node:path";\n${resolved}`
              : resolved,
            loader: "ts",
          };
        },
      );
    },
  };
}

export function standaloneCompileOptions(
  output: string,
  target?: StandaloneTarget,
): Bun.CompileBuildOptions {
  const windows = target
    ? target.startsWith("bun-windows-")
    : process.platform === "win32";
  const name = "ast-mcp";
  const allow: Bun.Build.TrimFeature[] = ["cli", "run", "install", "ffi"];
  // Windows probes DLLs in a separate interpreter. Its bun:ffi requires the JIT.
  if (windows) allow.push("jit", "interpreter");
  const outfile = path.join(output, windows ? `${name}.exe` : name);
  return {
    aot: true,
    functionSource: false,
    trim: { allow },
    // The runtime sidecar supplies native grammars and dynamically required packages.
    aotAllowCodeFromDisk: true,
    autoloadBunfig: false,
    autoloadDotenv: false,
    outfile,
    ...(target ? { target } : {}),
  };
}

export async function buildStandalones(
  root: string,
  output: string,
  workers: readonly string[],
  build: (outdir: string) => Promise<void>,
  assets: NativeAssets,
  compile: (
    options: Bun.BuildConfig,
  ) => Promise<Pick<Bun.BuildOutput, "success" | "logs">> = Bun.build,
): Promise<void> {
  const runtime = path.join(output, "runtime");
  await mkdir(output);
  try {
    const stage = await mkdtemp(path.join(output, ".build-"));
    await build(stage);
    await cp(
      path.join(root, "dist", "workers"),
      path.join(runtime, "workers"),
      {
        recursive: true,
        filter: (file) => !file.endsWith(".js") && !file.endsWith(".js.map"),
      },
    );
    // AOT module graphs and retrieval lanes cannot import the virtual entry.
    await cp(path.join(stage, "ast-mcp.js"), path.join(runtime, "graph.js"));
    await cp(path.join(stage, "workers"), path.join(runtime, "workers"), {
      recursive: true,
    });
    await cp(path.join(root, "templates"), path.join(runtime, "templates"), {
      recursive: true,
    });
    await Bun.write(
      path.join(runtime, "package.json"),
      JSON.stringify({ private: true, type: "module" }),
    );
    for (const { name, source } of [...assets.native, ...assets.packages]) {
      const destination = path.join(runtime, "node_modules", name);
      await mkdir(path.dirname(destination), { recursive: true });
      const grammar = name.startsWith("@ast-grep/lang-")
        ? assets.target
          ? path.join(
              source,
              "prebuilds",
              "prebuild-" + targets[assets.target][1],
              "parser.so",
            )
          : (requirePackage(name) as { libraryPath: string }).libraryPath
        : undefined;
      if (grammar) await access(grammar);
      await cp(source, destination, {
        dereference: true,
        filter(file) {
          if (!grammar) return true;
          const relative = path.relative(source, file);
          const topLevel = relative.split(path.sep)[0];
          if (topLevel === "prebuilds")
            return grammar === file || grammar.startsWith(file + path.sep);
          if (topLevel === "parser.so") return grammar === file;
          return topLevel !== "src";
        },
        recursive: true,
      });
    }

    const result = await compile({
      compile: standaloneCompileOptions(output, assets.target),
      entrypoints: [
        path.join(stage, "ast-mcp.js"),
        ...workers.map((worker) => path.join(stage, "workers", worker)),
      ],
      external: optionalExternals,
      format: "esm",
      target: "bun",
    });
    if (!result.success)
      throw new AggregateError(result.logs, "ast-mcp build failed");
    await rm(stage, { force: true, recursive: true });
  } catch (error) {
    await rm(output, { force: true, recursive: true });
    throw error;
  }
}
