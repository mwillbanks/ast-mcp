import { beforeEach, afterEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { McpServer } from "@modelcontextprotocol/server";

import {
  clearConfigCache,
  configRequestPaths,
  currentConfig,
  globalConfigPath,
  globalTelemetryEnabled,
  resolveConfig,
} from "../../src/config";
import { configRegistry } from "../../src/config/registry";
import { DEFAULT_EMBEDDING_MODEL } from "../../src/intelligence/retrieval/types.ts";
import {
  configuredExecution,
  localExecution,
} from "../../src/tools/configured";
import { createMockTime } from "../support/mock-time";

beforeEach(() => {
  createMockTime();
});

const created: string[] = [];

async function project(prefix: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  created.push(root);
  await mkdir(path.join(root, ".git"));
  return root;
}

afterEach(async () => {
  await configRegistry.close();
  clearConfigCache();
  await Promise.all(
    created
      .splice(0)
      .map((folder) => rm(folder, { force: true, recursive: true })),
  );
});

test("default strategies include native unified diffs without expanding explicit lists", async () => {
  const root = await project("ast-mcp-strategy-config-");
  const options = { cwd: root, env: {}, home: path.join(root, "home") };
  expect((await resolveConfig(options)).files.patch.strategies).toEqual([
    "ast",
    "aider_block",
    "unified_diff",
  ]);
  for (const strategies of [
    [],
    ["ast", "aider_block"],
    ["unified_diff"],
    ["ast", "aider_block", "unified_diff"],
  ] as const) {
    await writeFile(
      path.join(root, "ast-mcp.toml"),
      "version = 2\n[files.patch]\nstrategies = " +
        JSON.stringify(strategies) +
        "\n",
    );
    expect((await resolveConfig(options)).files.patch.strategies).toEqual([
      ...strategies,
    ]);
  }
});

test("only the global config can opt out of the mutation queue", async () => {
  const root = await project("ast-mcp-mutation-lock-config-");
  const home = path.join(root, "home");
  const options = { cwd: root, env: {}, home, platform: "linux" as const };
  const projectConfig = path.join(root, "ast-mcp.toml");
  const global = globalConfigPath(options);
  const setting = (enabled: boolean) =>
    `version = 2\n[safety]\nmutation_lock = ${enabled}\n`;

  await writeFile(projectConfig, setting(false));
  const projectOnly = await resolveConfig(options);
  expect(projectOnly.safety.mutationLock).toBe(true);
  expect(projectOnly.provenance["safety.mutation_lock"]).toBe("default");

  await mkdir(path.dirname(global), { recursive: true });
  await writeFile(global, setting(false));
  const globalOptOut = await resolveConfig(options);
  expect(globalOptOut.safety.mutationLock).toBe(false);
  expect(globalOptOut.provenance["safety.mutation_lock"]).toBe("global");

  await writeFile(projectConfig, setting(true));
  const projectOptIn = await resolveConfig(options);
  expect(projectOptIn.safety.mutationLock).toBe(true);
  expect(projectOptIn.provenance["safety.mutation_lock"]).toBe("project");
});

test("CLI output defaults and nested global/project precedence apply in both versions", async () => {
  const root = await project("ast-mcp-cli-output-config-");
  const home = path.join(root, "home");
  const options = { cwd: root, env: {}, home, platform: "linux" as const };
  const global = globalConfigPath(options);
  await mkdir(path.dirname(global), { recursive: true });
  await writeFile(
    global,
    'version = 2\n[cli.output]\ninteractive = "yaml"\nnon_interactive = "toml"\n',
  );
  await writeFile(
    path.join(root, "ast-mcp.toml"),
    'version = 2\n[cli.output]\nnon_interactive = "json"\n',
  );
  const config = await resolveConfig(options);
  expect(config.cli.output).toEqual({
    interactive: "yaml",
    nonInteractive: "json",
  });
  expect(config.provenance["cli.output.interactive"]).toBe("global");
  expect(config.provenance["cli.output.non_interactive"]).toBe("project");
  await writeFile(
    path.join(root, "ast-mcp.toml"),
    '[cli.output]\ninteractive = "human"\n',
  );
  clearConfigCache();
  const legacy = await resolveConfig(options);
  expect(legacy.cli.output).toEqual({
    interactive: "human",
    nonInteractive: "toml",
  });
  for (const field of ["interactive", "non_interactive"]) {
    await writeFile(
      path.join(root, "ast-mcp.toml"),
      `version = 2\n[cli.output]\n${field} = "xml"\n`,
    );
    clearConfigCache();
    await expect(resolveConfig(options)).rejects.toThrow();
  }
});

test("resolves defaults and platform global paths", async () => {
  const root = await project("ast-mcp-config-default-");
  const config = await resolveConfig({
    cwd: root,
    env: {},
    home: path.join(root, "home"),
    platform: "linux",
  });
  expect(config.projectRoot).toBe(root);
  expect(config.cli.output).toEqual({
    interactive: "human",
    nonInteractive: "json",
  });
  expect(config.workspace.roots).toEqual([root]);
  expect(config.safety).toMatchObject({
    allowAnyPath: false,
    allowExternalRoots: false,
    allowTempDirectory: true,
  });
  expect("formatting" in config).toBeFalse();
  expect("dependencies" in config).toBeFalse();
  expect(config.http).toEqual({
    host: "127.0.0.1",
    port: 3768,
    sessionSweepIntervalMs: 60_000,
    sessionTimeoutMs: 1_800_000,
  });
  expect(config.intelligence).toMatchObject({
    federation: { enabled: false },
    generation: { enabled: false, provider: null },
    retrieval: {
      embedding: {
        artifacts: DEFAULT_EMBEDDING_MODEL.artifacts,
        dimensions: 384,
        dtype: "q8",
        modelId: "onnx-community/granite-embedding-30m-english-ONNX",
        pooling: "mean",
      },
      semantic: false,
    },
    storage: { placement: { kind: "global" } },
  });
  expect(config.provenance["http.port"]).toBe("default");
  expect(
    globalConfigPath({
      env: {},
      home: path.join(root, "home"),
      platform: "win32",
    }),
  ).toBe(path.join(root, "home", "AppData/Roaming/ast-mcp/ast-mcp.toml"));
});

test("configs with removed formatting settings load with keys stripped", async () => {
  const root = await project("ast-mcp-config-removed-formatting-");
  await writeFile(
    path.join(root, "ast-mcp.toml"),
    'version = 2\n[formatting]\nenabled = true\nfallback = "dprint"\n',
  );
  const formatting = await resolveConfig({ cwd: root, env: {} });
  expect("formatting" in formatting).toBeFalse();
  clearConfigCache();
  await writeFile(
    path.join(root, "ast-mcp.toml"),
    'version = 2\n[dependencies]\ndprint_binary = "./bin/dprint"\n',
  );
  const dependencies = await resolveConfig({ cwd: root, env: {} });
  expect("dependencies" in dependencies).toBeFalse();
});

test("identical multi-root policies resolve and differing policies conflict", async () => {
  const first = await project("ast-mcp-config-format-a-");
  const second = await project("ast-mcp-config-format-b-");
  const roots = [first, second];
  const options = {
    clientRoots: roots,
    cwd: first,
    env: {},
    requestPaths: roots.map((root) => path.join(root, "example.ts")),
  };
  for (const root of roots)
    await writeFile(
      path.join(root, "ast-mcp.toml"),
      "version = 2\n[safety]\nrequire_hash = false\n",
    );
  expect((await resolveConfig(options)).projectRoot).toBe(first);

  await writeFile(
    path.join(second, "ast-mcp.toml"),
    "version = 2\n[safety]\nrequire_hash = true\n",
  );
  clearConfigCache();
  await expect(resolveConfig(options)).rejects.toThrow(
    "conflicting ast-mcp policies",
  );
});

test("compares project language pack policy independently of checkout directory", async () => {
  const first = await project("ast-mcp-config-pack-a-");
  const second = await project("ast-mcp-config-pack-b-");
  const roots = [first, second];
  const options = {
    clientRoots: roots,
    cwd: first,
    env: {},
    languagePackHost: { allowProject: true },
    requestPaths: roots.map((root) => path.join(root, "example.ts")),
  };
  for (const root of roots)
    await writeFile(
      path.join(root, "ast-mcp.toml"),
      'version = 2\n[language_packs]\nscope = "project"\n',
    );

  const config = await resolveConfig(options);
  expect(config.languagePacks).toMatchObject({
    scope: "project",
    directory: path.join(first, ".ast-mcp", "language-packs"),
  });

  await writeFile(
    path.join(second, "ast-mcp.toml"),
    'version = 2\n[language_packs]\nscope = "user"\n',
  );
  clearConfigCache();
  await expect(resolveConfig(options)).rejects.toThrow(
    "conflicting ast-mcp policies",
  );
  await expect(
    resolveConfig({ ...options, languagePackHost: { allowProject: false } }),
  ).rejects.toThrow("conflicting ast-mcp policies");
});

test("accepts stale language pack version pins without failing config load", async () => {
  const root = await project("ast-mcp-config-pack-stale-");
  await writeFile(
    path.join(root, "ast-mcp.toml"),
    'version = 2\n[language_packs]\nscope = "user"\n[language_packs.versions]\ngo = "0.0.0-stale"\n',
  );
  const config = await resolveConfig({
    cwd: root,
    env: {},
    requestPaths: [path.join(root, "example.ts")],
  });
  expect(config.languagePacks?.versions.go).toBe("0.0.0-stale");
});

test("validates and resolves intelligence placement, retrieval, and generation", async () => {
  const root = await project("ast-mcp-config-intelligence-");
  await writeFile(
    path.join(root, "ast-mcp.toml"),
    `version = 2

[intelligence.storage.placement]
kind = "parent"
levels = 2

[intelligence.federation]
enabled = true

[intelligence.retrieval]
semantic = true

[intelligence.retrieval.embedding]
model_id = "example/model"
revision = "pinned"
dimensions = 256
dtype = "fp16"
pooling = "cls"
workers = 2

[intelligence.generation]
enabled = true

[intelligence.generation.provider]
kind = "mcp"
server_id = "host"
model = "example-generator"
`,
  );
  const config = await resolveConfig({ cwd: root, env: {} });
  expect(config.intelligence).toMatchObject({
    federation: { enabled: true },
    generation: {
      enabled: true,
      provider: { kind: "mcp", model: "example-generator", serverId: "host" },
    },
    retrieval: {
      embedding: {
        artifacts: {},
        dimensions: 256,
        dtype: "fp16",
        modelId: "example/model",
        pooling: "cls",
        revision: "pinned",
        workers: 2,
      },
      semantic: true,
    },
    storage: { placement: { kind: "parent", levels: 2 } },
  });
});

test.each([
  "obsolete_binary",
  ["ast", "bro", "binary"].join("_"),
  ["ast", "Bro", "Binary"].join(""),
])(
  "rejects unsupported dependency setting %s in strict v2 configuration",
  async (setting) => {
    const root = await project("ast-mcp-config-obsolete-dependency-");
    await writeFile(
      path.join(root, "ast-mcp.toml"),
      `version = 2\n[dependencies]\n${setting} = "./bin/obsolete"\n`,
    );
    await expect(resolveConfig({ cwd: root, env: {} })).rejects.toThrow();
  },
);

test("deep merges global, project, and environment layers with provenance", async () => {
  const root = await project("ast-mcp-config-layers-");
  const globalHome = path.join(root, "xdg");
  const globalFile = path.join(globalHome, "ast-mcp/ast-mcp.toml");
  await mkdir(path.dirname(globalFile), { recursive: true });
  await mkdir(path.join(root, "nested"));
  await writeFile(
    globalFile,
    `[http]
  host = "global.example"
  port = 4000

  [safety]
  allow_external_roots = true

  [telemetry]
  enabled = false
  `,
  );
  await writeFile(
    path.join(root, "ast-mcp.toml"),
    `version = 1

[workspace]
roots = [".", "./nested"]

[http]
port = 5000

[safety]
allow_external_roots = false

`,
  );

  const config = await resolveConfig({
    cwd: root,
    env: {
      AST_MCP_HTTP_HOST: "env.example",
      AST_MCP_SESSION_TIMEOUT_MS: "9000",
      XDG_CONFIG_HOME: globalHome,
    },
    platform: "linux",
  });
  expect(config.workspace.roots).toEqual([root, path.join(root, "nested")]);
  expect(config.safety.allowExternalRoots).toBeFalse();
  expect(config.http.host).toBe("env.example");
  expect(config.http.port).toBe(5000);
  expect(config.http.sessionTimeoutMs).toBe(9000);
  expect(config.telemetry).toEqual({ enabled: false, globalEnabled: false });
  expect(config.provenance).toMatchObject({
    "telemetry.enabled": "global",
    "http.host": "environment",
    "http.port": "project",
    "safety.allow_external_roots": "project",
    "workspace.roots": "project",
  });
  expect(config.sources.environment).toEqual([
    "AST_MCP_HTTP_HOST",
    "AST_MCP_SESSION_TIMEOUT_MS",
  ]);
});

test("globalTelemetryEnabled picks up config file changes by mtime", async () => {
  const root = await project("ast-mcp-telemetry-cache-");
  const options = { env: {}, home: root, platform: "linux" as const };
  const global = globalConfigPath(options);
  await mkdir(path.dirname(global), { recursive: true });
  await writeFile(global, "version = 2\n[telemetry]\nenabled = false\n");
  expect(await globalTelemetryEnabled(options)).toBeFalse();
  expect(await globalTelemetryEnabled(options)).toBeFalse();
  await writeFile(global, "version = 2\n[telemetry]\nenabled = true\n");
  const later = new Date("2035-01-01T00:00:00.000Z");
  await utimes(global, later, later);
  expect(await globalTelemetryEnabled(options)).toBeTrue();
});

test("reports malformed TOML, unknown keys, and invalid environment values", async () => {
  const root = await project("ast-mcp-config-errors-");
  const file = path.join(root, "ast-mcp.toml");
  await writeFile(file, "value = [\n");
  await expect(resolveConfig({ cwd: root, env: {} })).rejects.toThrow(
    `${file}: invalid TOML`,
  );

  clearConfigCache();
  await writeFile(file, "[safety]\nallow_external_root = true\n");
  await expect(resolveConfig({ cwd: root, env: {} })).rejects.toThrow(
    "safety: Unrecognized key",
  );

  clearConfigCache();
  await rm(file);
  await expect(
    resolveConfig({
      cwd: root,
      env: { AST_MCP_ALLOW_EXTERNAL_ROOTS: "sometimes" },
    }),
  ).rejects.toThrow("AST_MCP_ALLOW_EXTERNAL_ROOTS must be");
  await expect(
    resolveConfig({ cwd: root, env: { PORT: "70000" } }),
  ).rejects.toThrow("PORT must be an integer from 1 to 65535");
  clearConfigCache();
  await writeFile(
    file,
    'version = 2\n[safety.hook]\nallow_tools = ["Bash"]\nblock_tools = ["bash"]\n',
  );
  await expect(resolveConfig({ cwd: root, env: {} })).rejects.toThrow(
    "cannot be both allowed and blocked",
  );
});

test("strips removed formatting keys at load but still rejects other unknown keys", async () => {
  const root = await project("ast-mcp-config-removed-keys-");
  const file = path.join(root, "ast-mcp.toml");
  await writeFile(
    file,
    [
      "version = 2",
      "[formatting]",
      "enabled = false",
      "[dependencies]",
      'dprint_binary = "/usr/bin/dprint"',
      "[telemetry]",
      "enabled = false",
      "",
    ].join("\n"),
  );
  const config = await resolveConfig({ cwd: root, env: {} });
  expect(config.telemetry.enabled).toBeFalse();
  expect(config.provenance["telemetry.enabled"]).toBe("project");
  expect("formatting" in config).toBeFalse();

  clearConfigCache();
  await writeFile(
    file,
    [
      "version = 2",
      "[formatting]",
      "enabled = false",
      "[dependencies]",
      'dprint_binary = "/usr/bin/dprint"',
      "[bogus]",
      "key = true",
      "",
    ].join("\n"),
  );
  await expect(resolveConfig({ cwd: root, env: {} })).rejects.toThrow(
    'Unrecognized key: "bogus"',
  );
});

test("reloads changed and deleted files while caching unchanged resolutions", async () => {
  const root = await project("ast-mcp-config-cache-");
  const file = path.join(root, "ast-mcp.toml");
  await writeFile(file, "[http]\nport = 3100\n");
  const first = await resolveConfig({ cwd: root, env: {} });
  const cached = await resolveConfig({ cwd: root, env: {} });
  expect(cached).toBe(first);

  await writeFile(file, "[http]\nport = 32000\n");
  const changed = await resolveConfig({ cwd: root, env: {} });
  expect(changed).not.toBe(first);
  expect(changed.http.port).toBe(32000);

  await rm(file);
  const deleted = await resolveConfig({ cwd: root, env: {} });
  expect(deleted.http.port).toBe(3768);
  expect(deleted.sources.project).toBeUndefined();
});

test("uses client roots and rejects a request crossing conflicting policies", async () => {
  const first = await project("ast-mcp-config-root-a-");
  const second = await project("ast-mcp-config-root-b-");
  await writeFile(
    path.join(first, "ast-mcp.toml"),
    "[safety]\nrequire_hash = false\n",
  );
  await writeFile(
    path.join(second, "ast-mcp.toml"),
    "[safety]\nrequire_hash = false\n",
  );

  const selected = await resolveConfig({
    clientRoots: [pathToFileURL(first).href, pathToFileURL(second).href],
    cwd: os.tmpdir(),
    env: {
      AST_MCP_HTTP_HOST: "client.example",
      AST_MCP_ROOTS: first,
    },
    requestPaths: [path.join(second, "value.ts")],
  });
  expect(selected.projectRoot).toBe(second);
  expect(selected.workspace.roots).toEqual([first, second]);
  expect(selected.trustedRoots).toEqual([
    ...new Set([first, second, await realpath(first), await realpath(second)]),
  ]);
  expect(selected.http.host).toBe("client.example");
  expect(selected.sources.environment).toEqual([
    "AST_MCP_ROOTS",
    "AST_MCP_HTTP_HOST",
  ]);

  await writeFile(
    path.join(second, "ast-mcp.toml"),
    "[safety]\nrequire_hash = true\n",
  );
  clearConfigCache();
  await expect(
    resolveConfig({
      clientRoots: [first, second],
      cwd: os.tmpdir(),
      env: {},
      requestPaths: [
        path.join(first, "value.ts"),
        path.join(second, "value.ts"),
      ],
    }),
  ).rejects.toThrow("conflicting ast-mcp policies");

  clearConfigCache();
  await writeFile(
    path.join(first, "ast-mcp.toml"),
    `version = 2

[[paths]]
id = "first-source"
path = "."
policies = { read = "allow", write = "request" }
`,
  );
  await writeFile(
    path.join(second, "ast-mcp.toml"),
    `version = 2

[[paths]]
id = "second-source"
path = "."
policies = { read = "deny", write = "request" }
`,
  );
  await expect(
    resolveConfig({
      clientRoots: [first, second],
      cwd: os.tmpdir(),
      env: {},
      requestPaths: [
        path.join(first, "value.ts"),
        path.join(second, "value.ts"),
      ],
    }),
  ).rejects.toThrow("conflicting ast-mcp policies");

  clearConfigCache();
  const sharedPolicy = `version = 2

[[paths]]
id = "shared-source"
path = "."
policies = { read = "allow", write = "allow" }
`;
  await Promise.all([
    writeFile(path.join(first, "ast-mcp.toml"), sharedPolicy),
    writeFile(path.join(second, "ast-mcp.toml"), sharedPolicy),
  ]);
  const compatible = await resolveConfig({
    clientRoots: [first, second],
    cwd: os.tmpdir(),
    env: {},
    requestPaths: [path.join(first, "value.ts"), path.join(second, "value.ts")],
  });
  expect(compatible.projectRoot).toBe(first);

  clearConfigCache();
  await Promise.all([
    writeFile(
      path.join(first, "ast-mcp.toml"),
      `${sharedPolicy}
[workspace]
worktrees = "include"
[mcp.configuration]
require_approval = true
`,
    ),
    writeFile(
      path.join(second, "ast-mcp.toml"),
      `${sharedPolicy}
[workspace]
worktrees = "ignore"
[mcp.configuration]
require_approval = false
`,
    ),
  ]);
  await expect(
    resolveConfig({
      clientRoots: [first, second],
      cwd: os.tmpdir(),
      env: {},
      requestPaths: [
        path.join(first, "value.ts"),
        path.join(second, "value.ts"),
      ],
    }),
  ).rejects.toThrow("conflicting ast-mcp policies");

  const orderedRules = [
    `[[paths]]
id = "workspace"
path = "."
policies = { read = "allow", write = "allow" }
includes = ["src/**", "tests/**"]
`,
    `[[paths]]
id = "configuration"
path = "./ast-mcp.toml"
policies = { read = "allow", write = "request" }
`,
  ];
  await Promise.all([
    writeFile(
      path.join(first, "ast-mcp.toml"),
      `version = 2
${orderedRules.join("\n")}`,
    ),
    writeFile(
      path.join(second, "ast-mcp.toml"),
      `version = 2
${[...orderedRules].reverse().join("\n")}`,
    ),
  ]);
  clearConfigCache();
  const reordered = await resolveConfig({
    clientRoots: [first, second],
    cwd: os.tmpdir(),
    env: {},
    requestPaths: [path.join(first, "value.ts"), path.join(second, "value.ts")],
  });
  expect(reordered.projectRoot).toBe(first);
});

test("extracts paths from declared file batches and direct tool shapes", () => {
  expect(
    configRequestPaths({
      files: {
        "/repo/a.ts": {
          destination: "/repo/b.ts",
          expectedSha256: "a".repeat(64),
        },
      },
      paths: ["src", "/repo/c.ts"],
    }),
  ).toEqual(["/repo/a.ts", "/repo/b.ts", "src", "/repo/c.ts"]);
});

test("runs local tool operations inside the active configuration", async () => {
  const config = await localExecution({}, currentConfig);
  expect(config.projectRoot).toBe(process.cwd());
});

test("wires negotiated MCP sampling with request context", async () => {
  let receivedContext: unknown;
  let capabilities: Record<string, unknown> = {};
  const server = {
    server: {
      createMessage: async (_request: unknown, context: unknown) => {
        receivedContext = context;
        return { content: { text: "{}" }, model: "test", role: "assistant" };
      },
      getClientCapabilities: () => capabilities,
      setNotificationHandler: () => {},
    },
  } as unknown as McpServer;
  const execution = configuredExecution(server);
  expect(
    execution.generationDependencies?.mcpClients?.host?.capabilities?.sampling,
  ).toBeUndefined();
  capabilities = { sampling: {} };
  const signal = new AbortController().signal;
  await execution.generationDependencies?.mcpClients?.host?.createMessage(
    {
      maxTokens: 10,
      messages: [{ content: { text: "test", type: "text" }, role: "user" }],
      modelPreferences: { hints: [{ name: "test" }] },
    },
    { signal },
  );
  expect(receivedContext).toEqual({ signal });
  expect(
    execution.generationDependencies?.mcpClients?.host?.capabilities?.sampling,
  ).toEqual({});
});

test("queries MCP roots only when the client advertises the capability and refreshes on notification", async () => {
  let unsupportedListCalled = false;
  const unsupported = {
    server: {
      getClientCapabilities: () => ({}),
      listRoots: async () => {
        unsupportedListCalled = true;
        return { roots: [] };
      },
      setNotificationHandler: () => {},
    },
  } as unknown as McpServer;
  const fallback = await configuredExecution(unsupported)({}, currentConfig);
  expect(fallback.projectRoot).toBe(process.cwd());
  expect(unsupportedListCalled).toBeFalse();

  const root = await project("ast-mcp-config-client-root-");
  const second = await project("ast-mcp-config-client-root-next-");
  await writeFile(path.join(root, "ast-mcp.toml"), "[http]\nport = 4321\n");
  await writeFile(path.join(second, "ast-mcp.toml"), "[http]\nport = 4322\n");
  let activeRoot = root;
  let listRootsCalls = 0;
  let rootsChanged: (() => void) | undefined;
  const supported = {
    server: {
      getClientCapabilities: () => ({ roots: {} }),
      listRoots: async () => {
        listRootsCalls += 1;
        return { roots: [{ uri: pathToFileURL(activeRoot).href }] };
      },
      setNotificationHandler: (method: string, handler: () => void) => {
        expect(method).toBe("notifications/roots/list_changed");
        rootsChanged = handler;
      },
    },
  } as unknown as McpServer;
  const execution = configuredExecution(supported);
  const selected = await execution(
    { path: path.join(root, "src") },
    currentConfig,
  );
  expect(selected.projectRoot).toBe(root);
  expect(selected.http.port).toBe(4321);
  expect(listRootsCalls).toBe(1);
  await execution({ path: path.join(root, "other") }, currentConfig);
  expect(listRootsCalls).toBe(1);

  activeRoot = second;
  rootsChanged?.();
  const refreshed = await execution(
    { path: path.join(second, "refreshed") },
    currentConfig,
  );
  expect(refreshed.projectRoot).toBe(second);
  expect(refreshed.http.port).toBe(4322);
  expect(listRootsCalls).toBe(2);
});
