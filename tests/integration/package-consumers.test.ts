import { test as bunTest, expect } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Language, Parser } from "web-tree-sitter";

import platforms from "../../bin/npm-platforms.json" with { type: "json" };
import packageJson from "../../package.json" with { type: "json" };
import { wasmGrammarAssets } from "../../src/intelligence/languages/shared/wasm-assets";
import { commandForPlatform } from "../../src/runtime/subprocess";
import {
  consumerBun,
  consumerEnvironment,
} from "../support/consumer-environment";
import {
  exerciseSkillsHttp,
  exerciseSkillsRequests,
  exerciseModernWorkspaceHttp,
  verifyIndexedHandoff,
} from "../support/skills-protocol";
import { removeTempDirectory } from "../support/temp-directory";
import { spawnHttpMcpProcess, spawnLiveProcess } from "./support/live-process";

async function command(
  args: string[],
  cwd: string,
  env = consumerEnvironment(),
  timeoutMs = 90_000,
): Promise<string> {
  const platformCommand = commandForPlatform(args[0]!, args.slice(1));
  const child = Bun.spawn([platformCommand.command, ...platformCommand.args], {
    cwd,
    env,
    stdin: "ignore",
    windowsVerbatimArguments: platformCommand.windowsVerbatimArguments,
    stderr: "pipe",
    stdout: "pipe",
    timeout: timeoutMs,
  });
  const [exitCode, stderr, stdout] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    new Response(child.stdout).text(),
  ]);
  if (exitCode !== 0) {
    const dependencyDiagnostics = args.includes("audit")
      ? await command(["npm", "ls", "sharp", "--all"], cwd, env).catch(String)
      : "";
    throw new Error(
      `${args.join(" ")} failed (exit ${exitCode}): ${stderr.trim()}\n${stdout.trim()}\n${dependencyDiagnostics}`,
    );
  }
  return stdout.trim();
}

function toolData<T>(
  result: Awaited<ReturnType<Client["callTool"]>>,
  step?: string,
): T {
  const details = JSON.stringify(result.structuredContent);
  expect(result.isError, step ? step + " " + details : details).not.toBeTrue();
  const data = (result.structuredContent as { data?: T } | undefined)?.data;
  expect(data).toBeDefined();
  if (!data) throw new Error("Tool omitted structured data");
  return data;
}

async function callPackageTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
) {
  try {
    return await client.callTool({ arguments: args, name });
  } catch (error) {
    throw new Error(`Packaged MCP ${name} operation failed: ${String(error)}`, {
      cause: error,
    });
  }
}

async function exercisePackage(
  client: Client,
  fixture: string,
  storagePath: string,
  writable: string,
): Promise<void> {
  const opened = await callPackageTool(client, "workspace_open", {
    directory: fixture,
    storage: { kind: "explicit", path: storagePath },
  });
  const id = toolData<{ workspace: { workspaceId: string } }>(opened).workspace
    .workspaceId;
  expect(id).toMatch(/^workspace:v1:[a-f0-9]{64}$/);
  const mapped = toolData<{
    files: Array<{ symbols: Array<{ name: string }> }>;
    scan: { parsed: number; omitted: number };
  }>(
    await callPackageTool(client, "map", {
      paths: ["entry.ts"],
      workspaceId: id,
    }),
  );
  expect(
    mapped.files.flatMap((file) => file.symbols.map((symbol) => symbol.name)),
  ).toContain("publish");

  expect(mapped.scan.parsed).toBe(1);
  expect(mapped.scan.omitted).toBe(0);
  const searched = toolData<{
    items: unknown[];
    scan: { parsed: number; omitted: number };
  }>(
    await callPackageTool(client, "run", {
      paths: ["entry.ts"],
      pattern: "export function publish($$$ARGS) { $$$BODY }",
      lang: "typescript",
      json: true,
      workspaceId: id,
    }),
  );
  expect(searched.items.length).toBeGreaterThan(0);
  expect(searched.scan.parsed).toBe(1);
  expect(searched.scan.omitted).toBe(0);
  for (const filename of ["grammar.toml", "grammar.yaml", "grammar.md"]) {
    const grammar = toolData<{
      scan: { parsed: number; omitted: number };
      files: unknown[];
    }>(
      await callPackageTool(client, "map", {
        paths: [filename],
        workspaceId: id,
      }),
    );
    expect(grammar.scan.parsed, filename).toBe(1);
    expect(grammar.scan.omitted, filename).toBe(0);
    expect(grammar.files, filename).toHaveLength(1);
    expect(grammar.files[0], filename).toMatchObject({
      diagnostics: [],
      partial: false,
    });
  }
  const astRead = toolData<{
    files: Array<{
      status: string;
      value?: { resolvedMode: string; content: unknown };
    }>;
  }>(
    await callPackageTool(client, "file_read", {
      files: [{ filePath: "entry.ts", mode: "ast" }],
      workspaceId: id,
    }),
  );
  expect(astRead.files[0]?.status).toBe("fulfilled");
  expect(astRead.files[0]?.value?.resolvedMode).toBe("ast");
  expect(JSON.stringify(astRead)).toContain("publish");

  const sqlFile = `${writable}.sql`;
  const sqlHashOutcome = toolData<{
    files: Array<{ status: string; value?: { sha256: string } }>;
  }>(
    await callPackageTool(client, "file_hash", {
      filePaths: [sqlFile],
      workspaceId: id,
    }),
  ).files[0]!;
  expect(sqlHashOutcome.status).toBe("fulfilled");
  const sqlHash = sqlHashOutcome.value!.sha256;
  const sqlPreview = toolData<{
    files: Record<
      string,
      {
        previewReceipt: string;
        sql: { validation: { status: string } };
      }
    >;
  }>(
    await callPackageTool(client, "file_patch", {
      files: {
        [sqlFile]: {
          aiderBlocks: [{ search: "SELECT 1;", replace: "SELECT 2;" }],
          expectedSha256: sqlHash,
          patchStrategy: "aider_block",
          preview: true,
          sql: { dialect: "postgresql", policy: "required" },
        },
      },
      workspaceId: id,
    }),
  );
  const preparedSql = Object.values(sqlPreview.files)[0]!;
  expect(preparedSql.sql.validation.status).toBe("valid");
  expect(await readFile(path.join(fixture, sqlFile), "utf8")).toBe(
    "SELECT 1;\n",
  );
  toolData(
    await callPackageTool(client, "file_patch", {
      files: {
        [sqlFile]: {
          expectedSha256: sqlHash,
          previewReceipt: preparedSql.previewReceipt,
        },
      },
      workspaceId: id,
    }),
  );
  expect(await readFile(path.join(fixture, sqlFile), "utf8")).toBe(
    "SELECT 2;\n",
  );
  const changedSqlHashOutcome = toolData<{
    files: Array<{ status: string; value?: { sha256: string } }>;
  }>(
    await callPackageTool(client, "file_hash", {
      filePaths: [sqlFile],
      workspaceId: id,
    }),
  ).files[0]!;
  expect(changedSqlHashOutcome.status).toBe("fulfilled");
  const changedSqlHash = changedSqlHashOutcome.value!.sha256;
  const invalidSql = await callPackageTool(client, "file_patch", {
    files: {
      [sqlFile]: {
        aiderBlocks: [{ search: "SELECT 2;", replace: "SELECT FROM;" }],
        expectedSha256: changedSqlHash,
        patchStrategy: "aider_block",
        sql: { dialect: "postgresql", policy: "required" },
      },
    },
    workspaceId: id,
  });
  expect(invalidSql.isError).toBeTrue();
  expect(invalidSql.structuredContent).toMatchObject({
    ok: false,
    error: {
      code: "sql_validation_rejected",
      details: {
        sql: {
          allowed: false,
          policy: "required",
          validation: { status: "invalid", complete: true },
        },
      },
    },
  });
  expect(await readFile(path.join(fixture, sqlFile), "utf8")).toBe(
    "SELECT 2;\n",
  );

  const built = toolData<{ generation: string }>(
    await callPackageTool(client, "index", {
      action: "build",
      workspaceId: id,
    }),
    "Build working index",
  );
  expect(built.generation).toMatch(/^generation:v1:[a-f0-9]{64}$/);
  const status = toolData<{
    counts: Record<string, number>;
    generation: string | null;
  }>(
    await callPackageTool(client, "index_status", {
      timeoutMs: 30_000,
      workspaceId: id,
    }),
    "Read newly built index",
  );
  expect(status.generation).toBe(built.generation);
  expect(status.counts.artifacts).toBeGreaterThan(0);
  expect(status.counts.chunks).toBeGreaterThan(0);
  expect(status.counts.publications).toBeGreaterThan(0);

  const retrieved = toolData<{ results: unknown[] }>(
    await callPackageTool(client, "retrieve", {
      budget: {
        maxBytes: 64_000,
        maxCandidates: 100,
        maxItems: 20,
        timeoutMs: 30_000,
      },
      query: "publish",
      semantic: false,
      workspaceId: id,
    }),
  );
  expect(retrieved.results.length).toBeGreaterThan(0);

  const hashed = toolData<{
    files: Array<{ status: string; value?: { sha256: string } }>;
  }>(
    await callPackageTool(client, "file_hash", {
      filePaths: [writable],
      workspaceId: id,
    }),
  );
  expect(hashed.files[0]?.status).toBe("fulfilled");
  const hashedSha256 = hashed.files[0]?.value?.sha256;
  const patch = {
    [writable]: {
      expectedSha256: hashedSha256,
      patchStrategy: "unified_diff",
      unifiedDiff: "@@ -1,2 +1,2 @@\n a\n-b\n+B\n",
    },
  };
  const listed = (await client.listTools()).tools.find(
    (tool) => tool.name === "file_patch",
  );
  expect(JSON.stringify(listed?.inputSchema)).toContain("unified_diff");
  expect(JSON.stringify(listed?.inputSchema)).toContain("unifiedDiff");
  const original = await readFile(path.join(fixture, writable));
  for (const invalid of [
    { ...patch[writable], unifiedDiff: "@@ -1 +1 @@\n-a\n" },
    { ...patch[writable], aiderBlocks: [] },
  ]) {
    const rejected = await callPackageTool(client, "file_patch", {
      files: { [writable]: invalid },
      workspaceId: id,
    });
    expect(rejected.isError).toBeTrue();
  }
  const preview = toolData<{
    files: Record<string, { previewReceipt: string }>;
  }>(
    await callPackageTool(client, "file_patch", {
      files: { [writable]: { ...patch[writable], preview: true, diff: true } },
      workspaceId: id,
    }),
  );
  expect(await readFile(path.join(fixture, writable))).toEqual(original);
  const previewReceipt = Object.values(preview.files)[0]!.previewReceipt;
  expect(previewReceipt).toBeString();
  toolData(
    await callPackageTool(client, "file_patch", {
      files: { [writable]: { expectedSha256: hashedSha256, previewReceipt } },
      workspaceId: id,
    }),
  );
  expect(await readFile(path.join(fixture, writable))).toEqual(
    Buffer.from("prefix\na\nB\n"),
  );
  // Reuse the selection so opening the workspace cannot start a second refresh.
  await verifyIndexedHandoff(id, (name, args) =>
    callPackageTool(client, name, args),
  );
  const stale = await callPackageTool(client, "file_patch", {
    files: patch,
    workspaceId: id,
  });
  expect(stale.isError).toBeTrue();
  expect(stale.structuredContent).toMatchObject({
    ok: false,
    error: { code: "stale_hash" },
  });
  expect(await readFile(path.join(fixture, writable), "utf8")).toBe(
    "prefix\na\nB\n",
  );
}

async function startHttpServer(executable: string, fixture: string) {
  const server = await spawnHttpMcpProcess(consumerBun, [executable, "mcp"], {
    cwd: fixture,
    env: consumerEnvironment(),
    timeoutMs: 30_000,
  });
  const client = new Client({ name: "package-http-smoke", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(server.url), {
      timeout: 5_000,
    });
    return {
      client,
      url: server.url,
      diagnostics: server.diagnostics,
      stop: server.stop,
    };
  } catch (error) {
    await client.close().catch(() => undefined);
    await server.stop();
    throw new Error(
      `Packaged HTTP server rejected MCP initialize: ${String(error)}\n${server.diagnostics()}`,
      { cause: error },
    );
  }
}

const test = bunTest.skipIf(process.env.AST_MCP_SKIP_PACKAGE_SMOKE === "1");

const selectedInstaller = process.env.AST_MCP_CONSUMER_INSTALLER;
if (
  selectedInstaller &&
  selectedInstaller !== "bun" &&
  selectedInstaller !== "npm"
)
  throw new Error("AST_MCP_CONSUMER_INSTALLER must be bun or npm");
async function exerciseConsumer(installer: string) {
  const repository = path.resolve(import.meta.dir, "../..");
  const owned = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-package-smoke-"));
  const fixture = path.join(owned, "fixture");
  try {
    let archive = process.env.AST_MCP_PACKAGE_ARCHIVE;
    if (!archive) {
      archive = path.join(owned, "ast-mcp.tgz");
      await command(
        [process.execPath, "scripts/build/pack-npm.ts", "root", archive],
        repository,
        undefined,
        90_000,
      );
    }
    archive = path.resolve(archive);
    const archivedPaths = await command(["tar", "-tzf", archive], repository);
    const bundledPackages = new Set(
      archivedPaths.split(/\r?\n/u).flatMap((entry) => {
        const [, modules, bundled] = entry.split("/");
        return modules === "node_modules" && bundled ? [bundled] : [];
      }),
    );
    expect(Array.from(bundledPackages).sort()).toEqual([
      "adm-zip",
      "onnxruntime-node",
    ]);
    expect(archivedPaths).toContain(
      "package/node_modules/onnxruntime-node/script/install.cjs",
    );
    expect(archivedPaths).toContain(
      "package/node_modules/onnxruntime-node/script/onnx-cuda.cjs",
    );
    expect(archivedPaths).not.toMatch(
      /libonnxruntime_providers_(?:cuda|shared|tensorrt)[.]so/u,
    );
    await command(["tar", "-xzf", archive, "-C", owned], repository);
    const files = new Set(archivedPaths.split(/\r?\n/u));
    for (const worker of [
      "code-intelligence",
      "embedding-model",
      "parser",
      "patch-strategy",
      "sql-postgres",
      "dynamic-wasm",
      "infra-wasm",
      "jvm-wasm",
      "legacy-wasm",
      "systems-wasm",
    ]) {
      const entry = `package/dist/workers/${worker}-worker.js`;
      expect(files.has(entry)).toBe(true);
      expect(files.has(entry + ".map")).toBe(true);
      const map = await Bun.file(path.join(owned, entry + ".map")).json();
      expect(map.sources.length).toBeGreaterThan(0);
      expect(
        map.sources.every(
          (source: string) =>
            source.startsWith("../../src/") ||
            source.startsWith("../../node_modules/"),
        ),
      ).toBe(true);
    }
    expect(files.has("package/templates/skills/ast-mcp/SKILL.md")).toBe(true);
    expect(files.has("package/templates/AGENTS.md")).toBe(true);
    expect(archivedPaths).not.toMatch(
      /^package\/dist\/.*(?:package[.]json|[.]d[.]ts|[.]aot[.]ts)$/mu,
    );
    const extracted = path.join(owned, "package");
    const manifest = await Bun.file(
      path.join(extracted, "package.json"),
    ).json();
    expect(manifest.bin).toEqual(packageJson.bin);
    expect(manifest.exports).toBeUndefined();
    for (const platform of Object.keys(platforms)) {
      expect(
        manifest.optionalDependencies[`${packageJson.name}-${platform}`],
      ).toBe(manifest.version);
    }
    if (process.platform !== "win32") {
      for (const bin of Object.values(packageJson.bin)) {
        expect((await stat(path.join(extracted, bin))).mode & 0o111).toBe(
          0o111,
        );
      }
    }
    await Parser.init();
    for (const grammar of wasmGrammarAssets) {
      const asset = path.join(
        owned,
        "package",
        "dist",
        "workers",
        "out",
        grammar,
        `tree-sitter-${grammar}.wasm`,
      );
      const language = await Language.load(asset);
      const parser = new Parser();
      try {
        parser.setLanguage(language);
        expect(parser.language).toBe(language);
        const tree = parser.parse("");
        expect(tree).not.toBeNull();
        tree?.delete();
      } finally {
        parser.delete();
      }
    }
    await command(["git", "init", "-q", fixture], repository);
    await Promise.all([
      writeFile(
        path.join(fixture, "entry.ts"),
        "export function publish(value: string) { return value; }\n",
      ),
      writeFile(
        path.join(fixture, "Main.java"),
        "public final class Main { public static void run() {} }\n",
      ),
      writeFile(
        path.join(fixture, "grammar.toml"),
        '[packageFixture]\nname = "native grammar"\n',
      ),
      writeFile(
        path.join(fixture, "grammar.yaml"),
        "packageFixture:\n  name: native grammar\n",
      ),
      writeFile(
        path.join(fixture, "grammar.md"),
        "# packageFixture\n\nNative grammar **content**.\n",
      ),
      writeFile(
        path.join(fixture, "bunfig.toml"),
        '[install]\nauto = "disable"\n',
      ),
      ...["stdio.txt", "http.txt", "modern.txt"].map((name) =>
        writeFile(path.join(fixture, `${name}.sql`), "SELECT 1;\n"),
      ),
      writeFile(path.join(fixture, "stdio.txt"), "prefix\na\nb\n"),
      writeFile(path.join(fixture, "http.txt"), "prefix\na\nb\n"),
      writeFile(path.join(fixture, "modern.txt"), "prefix\na\nb\n"),
    ]);
    await command(["git", "add", "."], fixture);
    await command(
      [
        "git",
        "-c",
        "user.email=package@example.invalid",
        "-c",
        "user.name=Package Smoke",
        "commit",
        "-qm",
        "fixture",
      ],
      fixture,
    );

    const consumer = path.join(owned, "consumer");
    // Fresh caches prevent local-tarball cache entries from masking changed bytes.
    const installEnvironment = {
      ...consumerEnvironment(),
      BUN_INSTALL_CACHE_DIR: path.join(owned, "bun-cache"),
      npm_config_cache: path.join(owned, "npm-cache"),
    };
    await mkdir(consumer);
    await writeFile(
      path.join(consumer, "package.json"),
      JSON.stringify({
        dependencies: { "@mwillbanks/ast-mcp": archive },
        private: true,
      }),
    );
    await command(
      installer === "bun"
        ? [process.execPath, "install", "--production", "--ignore-scripts"]
        : [
            "npm",
            "install",
            "--omit=dev",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
          ],
      consumer,
      installEnvironment,
      installer === "npm" ? 300_000 : 90_000,
    );
    const installedPackage = path.join(
      consumer,
      "node_modules",
      "@mwillbanks",
      "ast-mcp",
    );
    const installedManifest = JSON.parse(
      await readFile(path.join(installedPackage, "package.json"), "utf8"),
    );
    if (installer === "bun") {
      await command(
        [process.execPath, "install", "--lockfile-only", "--ignore-scripts"],
        consumer,
        installEnvironment,
      );
      expect(
        JSON.parse(
          await command(
            [process.execPath, "audit", "--json"],
            consumer,
            installEnvironment,
          ),
        ),
      ).toEqual({});
    } else {
      const audit = JSON.parse(
        await command(
          ["npm", "audit", "--omit=dev", "--json"],
          consumer,
          installEnvironment,
        ),
      );
      expect(audit.metadata.vulnerabilities.total).toBe(0);
    }
    expect(installedManifest.dependencies["@lancedb/lancedb"]).toBeUndefined();
    expect(installedManifest.devDependencies["@lancedb/lancedb"]).toBe(
      packageJson.devDependencies["@lancedb/lancedb"],
    );
    await expect(
      readFile(
        path.join(
          consumer,
          "node_modules",
          "@lancedb",
          "lancedb",
          "package.json",
        ),
        "utf8",
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const launcherCandidates = (
      process.platform === "win32"
        ? ["ast-mcp.exe", "ast-mcp.cmd", "ast-mcp"]
        : ["ast-mcp"]
    ).map((name) => path.join(consumer, "node_modules", ".bin", name));
    const launcher = (
      await Promise.all(
        launcherCandidates.map(async (candidate) =>
          (await Bun.file(candidate).exists()) ? candidate : undefined,
        ),
      )
    ).find(Boolean);
    if (!launcher)
      throw new Error("Consumer installation omitted the ast-mcp launcher");
    // A PR can reuse a published version. Its registry binaries are not this
    // candidate. Exercise the root fallback here; qualify-npm tests paired archives.
    for (const platform of Object.keys(platforms)) {
      const name = `${packageJson.name}-${platform}`;
      for (const base of [consumer, installedPackage]) {
        const directory = path.join(base, "node_modules", name);
        const sibling = Bun.file(path.join(directory, "package.json"));
        if (!(await sibling.exists())) continue;
        expect(await sibling.json()).toMatchObject({
          name,
          version: manifest.version,
        });
        await rename(
          directory,
          path.join(owned, path.basename(base) + "-" + platform),
        );
      }
    }
    expect(await command([launcher, "--version"], fixture)).toBe(
      manifest.version,
    );
    // An ignored stdin reproduces startup with immediate EOF through the real launcher.
    expect(await command([launcher, "mcp"], fixture)).toBe("");
    const executable = path.join(installedPackage, "dist", "ast-mcp.js");
    expect(await readFile(executable, "utf8")).toContain(
      "workers/embedding-model-worker.js",
    );
    expect(await readFile(executable, "utf8")).toContain(
      "workers/patch-strategy-worker.js",
    );
    const modelWorkerPath = path.join(
      installedPackage,
      "dist",
      "workers",
      "embedding-model-worker.js",
    );
    const modelWorkerResult = JSON.parse(
      await command(
        [
          consumerBun,
          "--eval",
          `import { Worker } from "node:worker_threads";
       import { pathToFileURL } from "node:url";
       const worker = new Worker(pathToFileURL(${JSON.stringify(modelWorkerPath)}));
       try {
         const result = await new Promise((resolve, reject) => {
           const timer = setTimeout(() => reject(new Error("packaged model worker timed out")), 5000);
           worker.once("error", reject);
           worker.once("message", value => { clearTimeout(timer); resolve(value); });
           worker.postMessage({ id: 1, kind: "transformers", allowDownload: false, config: { artifacts: {}, dimensions: 2 }, texts: ["query"] });
         });
         console.log(JSON.stringify(result));
       } finally { await worker.terminate(); }`,
        ],
        consumer,
      ),
    );
    expect(modelWorkerResult).toEqual({
      id: 1,
      error: "embedding_model_not_configured",
      errorName: "EmbeddingUnavailableError",
    });
    const patchWorkerPath = path.join(
      installedPackage,
      "dist",
      "workers",
      "patch-strategy-worker.js",
    );
    const patchWorkerResult = JSON.parse(
      await command(
        [
          consumerBun,
          "--eval",
          `import { Worker } from "node:worker_threads";
       import { pathToFileURL } from "node:url";
       const { LanguageRegistry } = await import(pathToFileURL(${JSON.stringify(path.join(installedPackage, "src", "intelligence", "parser", "registry.ts"))}));
       const toml = (await import("@ast-grep/lang-toml")).default;
       const registry = new LanguageRegistry(() => {});
       const libraryPath = toml.libraryPath;
       const sha256 = new Bun.CryptoHasher("sha256").update(await Bun.file(libraryPath).arrayBuffer()).digest("hex");
       await registry.addDynamic({
         astGrepLanguage:"PackagedToml", dynamicAsset:{libraryPath,sha256,languageSymbol:toml.languageSymbol,expandoChar:toml.expandoChar},
         extensions:[".packagedtoml"],grammarVersion:"package-fixture",languageId:"packaged-toml"
       },{
         callResolution:false,embeddedLanguages:false,exportResolution:false,importResolution:false,
         inheritanceResolution:false,match:true,parse:true,rewrite:true,structuralRead:true,symbolExtraction:false
       });
       const results = [];
         for (const [language, original, replacement] of [
           ["typescript", "const value = 1", "const value = 2"],
           ["packaged-toml", "answer = 1", "answer = 2"]
         ]) {
           const worker = new Worker(pathToFileURL(${JSON.stringify(patchWorkerPath)}));
           try {
           results.push(await new Promise((resolve, reject) => {
             const timer = setTimeout(() => reject(new Error("packaged patch worker timed out")), 5000);
             worker.once("error", reject);
             worker.once("message", value => { clearTimeout(timer); resolve(value); });
             worker.postMessage({strategy:"ast", manifest:registry.dynamicManifest(), context:{
               original, language, astRules:[{pattern:original,fix:replacement}],
               aiderBlocks:[],capabilities:{effective:{patch:["ast"]}}
             }});
           }));
           } finally { await worker.terminate(); }
         }
         console.log(JSON.stringify(results));`,
        ],
        consumer,
      ),
    );
    expect(patchWorkerResult).toEqual(
      ["const value = 2", "answer = 2"].map((candidate) => ({
        ok: true,
        patch: {
          candidate,
          metadata: {
            engine: "ast-mcp.native",
            matches: 1,
            operations: 1,
            strategy: "ast",
          },
        },
      })),
    );
    const canonicalFixture = await realpath(fixture);
    const jsonOutput = JSON.parse(
      await command([consumerBun, executable, "config", "validate"], fixture),
    );
    expect(jsonOutput).toMatchObject({ valid: true });
    expect(await realpath(jsonOutput.projectRoot)).toBe(canonicalFixture);
    for (const format of ["human", "json", "yaml", "toml"] as const) {
      const output = await command(
        [consumerBun, executable, "--output", format, "config", "validate"],
        fixture,
      );
      if (format === "human")
        expect(output).toContain("Configuration validation");
      else {
        const parsed =
          format === "json"
            ? JSON.parse(output)
            : format === "yaml"
              ? Bun.YAML.parse(output)
              : Bun.TOML.parse(output);
        expect(parsed).toMatchObject({ valid: true });
        expect(await realpath(parsed.projectRoot as string)).toBe(
          canonicalFixture,
        );
      }
    }
    const exported = JSON.parse(
      await command(
        [
          consumerBun,
          executable,
          "skills",
          "export",
          path.join(owned, "exported-skills"),
        ],
        fixture,
      ),
    );
    expect(exported).toMatchObject({
      operation: "export",
      preserved: [],
      written: expect.arrayContaining(["SKILL.md"]),
    });
    const exportedDirectory = path.join(owned, "exported-skills");
    const updateArguments = [
      consumerBun,
      executable,
      "skills",
      "update",
      exportedDirectory,
      "--output",
      "json",
    ];
    const unchangedSkills = JSON.parse(await command(updateArguments, fixture));
    expect(unchangedSkills).toMatchObject({
      operation: "update",
      written: [],
      updated: [],
      conflicts: [],
    });
    expect(unchangedSkills.unchanged).toContain("SKILL.md");
    const skillPath = path.join(exportedDirectory, "SKILL.md");
    const currentSkill = await readFile(skillPath, "utf8");
    const exportManifestPath = path.join(
      exportedDirectory,
      ".ast-mcp-export.json",
    );
    const exportManifest = JSON.parse(
      await readFile(exportManifestPath, "utf8"),
    );
    // Simulate a previously exported version with its matching managed baseline.
    const previousSkill = "# Previous bundled skill\n";
    await writeFile(skillPath, previousSkill);
    exportManifest.files["SKILL.md"] = createHash("sha256")
      .update(previousSkill)
      .digest("hex");
    await writeFile(exportManifestPath, JSON.stringify(exportManifest));
    const refreshedSkills = JSON.parse(await command(updateArguments, fixture));
    expect(refreshedSkills.updated).toEqual(["SKILL.md"]);
    expect(refreshedSkills.conflicts).toEqual([]);
    expect(await readFile(skillPath, "utf8")).toBe(currentSkill);
    expect(
      JSON.parse(await readFile(exportManifestPath, "utf8")).files["SKILL.md"],
    ).toBe(createHash("sha256").update(currentSkill).digest("hex"));
    const customized = currentSkill + "\nUser customization\n";
    await writeFile(skillPath, customized);
    const conflictProcess = Bun.spawn(updateArguments, {
      cwd: fixture,
      env: consumerEnvironment(),
      stderr: "pipe",
      stdout: "pipe",
      timeout: 90_000,
    });
    const [conflictExit, conflictStdout, conflictStderr] = await Promise.all([
      conflictProcess.exited,
      new Response(conflictProcess.stdout).text(),
      new Response(conflictProcess.stderr).text(),
    ]);
    expect(conflictExit).not.toBe(0);
    expect(JSON.parse(conflictStdout)).toMatchObject({
      operation: "update",
      conflicts: ["SKILL.md"],
      preserved: ["SKILL.md"],
    });
    expect(conflictStderr).toContain("Compare these files with a fresh export");
    expect(await readFile(skillPath, "utf8")).toBe(customized);
    const skills = spawnLiveProcess(consumerBun, [executable, "mcp"], {
      cwd: fixture,
      env: consumerEnvironment(),
      timeoutMs: 30_000,
    });
    let requestId = 0;
    try {
      await exerciseSkillsRequests(async (method, params = {}) => {
        const id = ++requestId;
        skills.process.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            method,
            params: {
              ...params,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
              },
            },
          }) + "\n",
        );
        for (;;) {
          const message = JSON.parse(await skills.readStdoutLine());
          if (message.id === id) return message;
        }
      });
      skills.process.stdin.end();
      expect(await skills.waitForExit()).toBe(0);
    } finally {
      await skills.stop();
    }
    const stdio = new Client({ name: "package-stdio-smoke", version: "1" });
    const stdioTransport = new StdioClientTransport({
      args: [executable, "mcp"],
      command: consumerBun,
      env: consumerEnvironment(),
      cwd: fixture,
      stderr: "pipe",
    });
    await stdio.connect(stdioTransport);
    try {
      await exercisePackage(
        stdio,
        fixture,
        path.join(owned, "stdio-storage"),
        "stdio.txt",
      );
    } finally {
      await stdio.close();
    }

    const httpServer = await startHttpServer(executable, fixture);
    try {
      await exerciseSkillsHttp(httpServer.url);
      await exerciseModernWorkspaceHttp(
        httpServer.url,
        fixture,
        path.join(owned, "modern-storage"),
      );
      try {
        try {
          await exercisePackage(
            httpServer.client,
            fixture,
            path.join(owned, "http-storage"),
            "http.txt",
          );
        } catch (error) {
          throw new Error(
            `Packaged HTTP lifecycle failed: ${String(error)}\n${httpServer.diagnostics()}`,
            { cause: error },
          );
        }
      } finally {
        await httpServer.client.close();
      }
    } finally {
      await httpServer.stop();
    }
  } finally {
    await removeTempDirectory(owned);
  }
}

test("standalone telemetry flushes anonymous events without installed SDKs", async () => {
  const owned = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-sdk-"));
  try {
    const entry = path.join(owned, "entry.ts");
    const binary = path.join(
      owned,
      process.platform === "win32" ? "probe.exe" : "probe",
    );
    await writeFile(
      entry,
      `
import { Telemetry } from ${JSON.stringify(path.resolve(import.meta.dir, "../../src/runtime/telemetry.ts"))};
const events = [];
const telemetry = new Telemetry({
  globalEnabled: async () => true,
  fetch: async (_, options) => {
    const { batch } = JSON.parse(options.body);
    events.push(...batch);
    return Response.json({ results: Object.fromEntries(batch.map(({ uuid }) => [uuid, { result: "ok" }])) });
  },
});
await telemetry.run("file_read", async () => {
  telemetry.select({ telemetry: { enabled: true, globalEnabled: true } });
  throw new Error("private standalone failure");
}).catch(() => {});
await telemetry.close();
console.log(JSON.stringify({ events, acknowledged: telemetry.delivery.acknowledged }));
`,
    );
    await command(
      [process.execPath, "build", "--compile", entry, "--outfile", binary],
      owned,
    );
    const output = await command([binary], owned);
    expect(output).not.toContain("private standalone failure");
    const { events, acknowledged } = JSON.parse(output);
    expect(events.map((item: { event: string }) => item.event).sort()).toEqual([
      "$exception",
      "$mcp_tool_call",
    ]);
    expect(acknowledged).toBe(2);
  } finally {
    await removeTempDirectory(owned);
  }
});

test.each(selectedInstaller ? [selectedInstaller] : ["bun", "npm"])(
  "%s production package supports stdio and HTTP lifecycle operations",
  exerciseConsumer,
  360_000,
);
