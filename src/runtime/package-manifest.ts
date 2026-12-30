/** Shared package-relative allowlist for source execution and compiled builds. */
export function packageManifest(root: string): string[] {
  return Array.from(
    new Bun.Glob("src/**/*.ts").scanSync({
      cwd: root,
      onlyFiles: true,
      followSymlinks: false,
    }),
    (file) => file.replaceAll("\\", "/"),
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
    .sort();
}
