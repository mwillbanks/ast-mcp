import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import type { BunPlugin } from "bun";

import {
  resolveWasmGrammarAsset,
  wasmGrammarAssets as grammarAssets,
  wasmProviderVersions,
} from "../../src/intelligence/languages/shared/wasm-assets.ts";
import {
  buildStandalones,
  optionalExternals,
  standaloneAssetsPlugin,
  standaloneNativeAssets,
  standaloneTarget,
} from "./standalone.ts";

const revision = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
  cwd: path.resolve(import.meta.dir, "../.."),
  stderr: "pipe",
});
const buildId =
  revision.exitCode === 0 ? revision.stdout.toString().trim() : "source";
const providerMetadata = {
  AST_MCP_SOURCE_FILES: JSON.stringify(
    (
      await Array.fromAsync(
        new Bun.Glob("src/**/*.ts").scan({
          cwd: path.resolve(import.meta.dir, "../.."),
        }),
      )
    )
      .concat([
        "dist/ast-mcp.js",
        "dist/workers/code-intelligence-worker.js",
        "dist/workers/parser-worker.js",
        "dist/workers/sql-postgres-worker.js",
        "dist/workers/embedding-model-worker.js",
        "dist/workers/patch-strategy-worker.js",
        "dist/workers/dynamic-wasm-worker.js",
        "dist/workers/infra-wasm-worker.js",
        "dist/workers/jvm-wasm-worker.js",
        "dist/workers/legacy-wasm-worker.js",
        "dist/workers/systems-wasm-worker.js",
      ])
      .sort(),
  ),
  AST_MCP_BUILD_ID: JSON.stringify(
    /^[a-f0-9]{40}$/.test(buildId) ? buildId : "source",
  ),
  AST_MCP_WASM_PROVIDER_VERSIONS: JSON.stringify(wasmProviderVersions()),
};
const root = path.resolve(import.meta.dir, "../..");
const outdir = path.join(root, "dist");
const workerOutdir = path.join(outdir, "workers");
const [mode, destination, ...extra] = process.argv.slice(2);
const options = new Map<string, string>();
const usage =
  "Usage: bun run build [--standalone <new-directory> [--target <bun-target>] [--native-root <directory>]]";
if (mode !== undefined && (mode !== "--standalone" || !destination))
  throw new Error(usage);
for (let index = 0; index < extra.length; index += 2) {
  const [key, value] = [extra[index], extra[index + 1]];
  if (
    (key !== "--target" && key !== "--native-root") ||
    !value ||
    value.startsWith("--") ||
    options.has(key)
  )
    throw new Error(usage);
  options.set(key, value);
}
const requestedTarget = options.get("--target");
const nativeRoot = options.get("--native-root");
const assets = destination
  ? standaloneNativeAssets(
      root,
      requestedTarget ? standaloneTarget(requestedTarget) : undefined,
      nativeRoot ? path.resolve(nativeRoot) : undefined,
    )
  : undefined;
// Preserve package-relative native binaries and grammar assets at runtime.
// Bundle the LanceDB facade to exclude its obsolete optional embedding providers.
const nativeExternals = [
  "libpg-query",
  "onnxruntime-node",
  "@ast-grep/napi",
  "@ast-grep/napi-*",
  "@ast-grep/lang-*",
  "@lancedb/lancedb-*",
  ...optionalExternals,
];
const standaloneExternals = ["@ast-grep/lang-*", ...optionalExternals];
const workers = [
  {
    client: "src/runtime/sql-postgres.ts",
    entrypoint: "src/runtime/sql-postgres-worker.ts",
    output: "sql-postgres-worker.js",
  },
  {
    client: "src/patch/strategy/worker-client.ts",
    entrypoint: "src/patch/strategy/worker.ts",
    output: "patch-strategy-worker.js",
  },
  {
    client: "src/intelligence/retrieval/worker-session.ts",
    entrypoint: "src/intelligence/retrieval/model-worker.ts",
    output: "embedding-model-worker.js",
  },
  {
    client: "src/intelligence/parser/pool.ts",
    entrypoint: "src/intelligence/parser/worker.ts",
    output: "parser-worker.js",
  },
  {
    client: "src/tools/code-intelligence.ts",
    entrypoint: "src/tools/code-intelligence-worker.ts",
    output: "code-intelligence-worker.js",
  },
  {
    client: "src/intelligence/languages/dynamic/analyzer.ts",
    entrypoint: "src/intelligence/languages/shared/wasm-dynamic-worker.ts",
    output: "dynamic-wasm-worker.js",
  },
  {
    client: "src/intelligence/languages/infra/worker-client.ts",
    entrypoint: "src/intelligence/languages/shared/wasm-infra-worker.ts",
    output: "infra-wasm-worker.js",
  },
  {
    client: "src/intelligence/languages/jvm/worker-client.ts",
    entrypoint: "src/intelligence/languages/shared/wasm-jvm-worker.ts",
    output: "jvm-wasm-worker.js",
  },
  {
    client: "src/intelligence/languages/legacy/analyzer.ts",
    entrypoint: "src/intelligence/languages/shared/wasm-legacy-worker.ts",
    output: "legacy-wasm-worker.js",
  },
  {
    client: "src/intelligence/languages/systems/worker-client.ts",
    entrypoint: "src/intelligence/languages/shared/wasm-systems-worker.ts",
    output: "systems-wasm-worker.js",
  },
] as const;

function assertBuild(
  label: string,
  result: Awaited<ReturnType<typeof Bun.build>>,
): void {
  if (result.success) return;
  for (const log of result.logs) console.error(log);
  throw new Error(`${label} build failed`);
}

await rm(outdir, { force: true, recursive: true });

function packagedWorkerPlugin(directory = "./workers"): BunPlugin {
  return {
    name: "packaged-worker-urls",
    setup(build) {
      build.onLoad(
        {
          filter:
            /src[\\/]+(?:intelligence[\\/]+parser[\\/]+pool|intelligence[\\/]+retrieval[\\/]+worker-session|patch[\\/]+strategy[\\/]+worker-client|runtime[\\/]+sql-postgres|tools[\\/]+code-intelligence|intelligence[\\/]+languages[\\/]+(?:dynamic[\\/]+analyzer|legacy[\\/]+analyzer|(?:infra|jvm|systems)[\\/]+worker-client))\.ts$/,
        },
        async ({ path: filePath }: { path: string }) => {
          const relative = path
            .relative(root, filePath)
            .split(path.sep)
            .join("/");
          const worker = workers.find((item) => item.client === relative);
          if (!worker) return;
          const source = await Bun.file(filePath).text();
          const original = relative.startsWith("src/intelligence/languages/")
            ? "wasm-worker.ts"
            : path.basename(worker.entrypoint);
          const marker = new RegExp(
            String.raw`new URL\(\s*"\./${original.replace(".", "[.]")}"\s*,\s*import\.meta\.url\s*,?\s*\)`,
          );
          if (!marker.test(source))
            throw new Error(`Worker URL marker is missing from ${relative}`);
          return {
            contents: source.replace(
              marker,
              `new URL("${directory}/${worker.output}", import.meta.url)`,
            ),
            loader: "ts" as const,
          };
        },
      );
    },
  };
}

async function buildCli(directory: string, standalone = false): Promise<void> {
  assertBuild(
    "CLI",
    await Bun.build({
      entrypoints: [path.join(root, "bin/ast-mcp.ts")],
      external: standalone ? standaloneExternals : nativeExternals,
      define: providerMetadata,
      format: "esm",
      minify: true,
      outdir: directory,
      plugins: [
        packagedWorkerPlugin(),
        ...(standalone && assets ? [standaloneAssetsPlugin(assets)] : []),
      ],
      sourcemap: "external",
      target: "bun",
    }),
  );
}

await buildCli(outdir);
const launcher = path.join(outdir, "ast-mcp-launch.cjs");
await Promise.all([
  copyFile(path.join(root, "bin/ast-mcp-launch.cjs"), launcher),
  copyFile(
    path.join(root, "bin/npm-platforms.json"),
    path.join(outdir, "npm-platforms.json"),
  ),
]);
await chmod(launcher, 0o755);

// Library mode typechecks and bundles the worker graph together. Publish only
// the runtime entries and maps, not its inferred exports or declarations.
// The CLI and standalone workers need Bun.build's URL and native asset plugins.
async function buildWorkerLibrary(): Promise<void> {
  const stage = await mkdtemp(path.join(outdir, ".worker-library-"));
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "build",
        "--library",
        "--target=bun",
        "--format=esm",
        "--minify",
        "--sourcemap=external",
        "--root",
        "src",
        "--outdir",
        stage,
        "--define",
        `AST_MCP_WASM_PROVIDER_VERSIONS=${providerMetadata.AST_MCP_WASM_PROVIDER_VERSIONS}`,
        ...nativeExternals.flatMap((name) => ["--external", name]),
        ...workers.map((worker) => worker.entrypoint),
      ],
      { cwd: root, stdout: "ignore", stderr: "inherit" },
    );
    if ((await child.exited) !== 0)
      throw new Error("Worker library build failed");
    await mkdir(workerOutdir, { recursive: true });
    for (const worker of workers) {
      const entry = path
        .relative("src", worker.entrypoint)
        .replace(/\.ts$/u, ".js");
      const source = path.join(stage, entry);
      const destination = path.join(workerOutdir, worker.output);
      await copyFile(source, destination);
      // Flattening the library output changes each map's base directory.
      const map = await Bun.file(source + ".map").json();
      map.sources = map.sources.map((file: string) =>
        path
          .relative(workerOutdir, path.resolve(path.dirname(source), file))
          .split(path.sep)
          .join("/"),
      );
      await Bun.write(destination + ".map", JSON.stringify(map));
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function buildStandaloneWorkers(directory: string): Promise<void> {
  for (const worker of workers) {
    assertBuild(
      worker.output,
      await Bun.build({
        entrypoints: [path.join(root, worker.entrypoint)],
        external: standaloneExternals,
        define: providerMetadata,
        format: "esm",
        minify: true,
        naming: worker.output,
        outdir: directory,
        plugins: assets
          ? [packagedWorkerPlugin("."), standaloneAssetsPlugin(assets)]
          : [],
        sourcemap: "external",
        target: "bun",
      }),
    );
  }
}

await buildWorkerLibrary();

// Inspect executable JavaScript only; source maps retain original source paths.
for (const artifact of [
  "ast-mcp.js",
  ...workers.map((worker) => `workers/${worker.output}`),
]) {
  const source = await Bun.file(path.join(outdir, artifact)).text();
  if (/Cannot require module[\s"' +]*@(?:ast-grep|lancedb)\//u.test(source))
    throw new Error(`Native throwing stub in ${artifact}`);
  if (
    /(?:[A-Za-z]:[\\/]|\/)[^"'\r\n]*node_modules[\\/]@ast-grep[\\/]lang-/u.test(
      source,
    )
  )
    throw new Error(`Build-machine grammar path in ${artifact}`);
}

const treeSitterAssets = path.join(root, "node_modules", "tree-sitter-wasm");
await Promise.all([
  copyFile(
    path.join(treeSitterAssets, "manifest.json"),
    path.join(workerOutdir, "manifest.json"),
  ),
  copyFile(
    path.join(root, "node_modules", "web-tree-sitter", "web-tree-sitter.wasm"),
    path.join(workerOutdir, "web-tree-sitter.wasm"),
  ),
]);
for (const grammar of grammarAssets) {
  const grammarDirectory = path.join(workerOutdir, "out", grammar);
  await mkdir(grammarDirectory, { recursive: true });
  await copyFile(
    resolveWasmGrammarAsset(grammar),
    path.join(grammarDirectory, `tree-sitter-${grammar}.wasm`),
  );
}

if (destination && assets) {
  await buildStandalones(
    root,
    path.resolve(destination),
    workers.map((worker) => worker.output),
    async (stage) => {
      await buildCli(stage, true);
      await buildStandaloneWorkers(path.join(stage, "workers"));
    },
    assets,
  );
}
