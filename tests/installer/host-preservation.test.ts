import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { install, uninstall, update } from "../../src/installer";

const created: string[] = [];
const oldCodexHome = process.env.CODEX_HOME;
const oldPathExt = process.env.PATHEXT;
afterEach(async () => {
  if (oldCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = oldCodexHome;
  if (oldPathExt === undefined) delete process.env.PATHEXT;
  else process.env.PATHEXT = oldPathExt;
  await Promise.all(
    created.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-host-preserve-"));
  created.push(root);
  const home = path.join(root, "home");
  await mkdir(home);
  process.env.CODEX_HOME = path.join(home, ".codex");
  return { root, home, scope: "local" as const, verifyLaunch: async () => {} };
}

test("JSON host refresh and uninstall preserve user server settings across transports", async () => {
  for (const target of ["claude", "copilot"] as const) {
    const options = await fixture();
    const file = path.join(
      options.root,
      target === "claude" ? ".mcp.json" : ".github/mcp.json",
    );
    await mkdir(path.dirname(file), { recursive: true });
    const custom = {
      env: { CUSTOM: "unique-env-secret" },
      headers: { Authorization: "unique-header-secret" },
      timeout: 45000,
      tools: ["file_read"],
      disabledTools: ["file_delete"],
    };
    await writeFile(
      file,
      JSON.stringify({
        mcpServers: {
          "ast-mcp": { command: "old", args: ["old"], ...custom },
          other: { command: "keep" },
        },
      }),
    );
    await install({ ...options, targets: [target], transport: "http" });
    let server = JSON.parse(await readFile(file, "utf8")).mcpServers["ast-mcp"];
    expect(server).toMatchObject(custom);
    expect(server.command).toBeUndefined();
    const receiptFile = file + ".ast-mcp.json";
    const receiptText = await readFile(receiptFile, "utf8");
    expect(receiptText).not.toContain("unique-env-secret");
    expect(receiptText).not.toContain("unique-header-secret");
    if (process.platform !== "win32") {
      expect((await stat(receiptFile)).mode & 0o777).toBe(0o600);
      await chmod(receiptFile, 0o640);
    }
    await update({ ...options, targets: [target], transport: "stdio" });
    server = JSON.parse(await readFile(file, "utf8")).mcpServers["ast-mcp"];
    expect(server).toMatchObject(custom);
    expect(server.url).toBeUndefined();
    if (process.platform !== "win32")
      expect((await stat(receiptFile)).mode & 0o777).toBe(0o600);
    await uninstall({ ...options, targets: [target] });
    const value = JSON.parse(await readFile(file, "utf8"));
    expect(value.mcpServers["ast-mcp"]).toEqual({
      command: "old",
      args: ["old"],
      ...custom,
    });
    expect(value.mcpServers.other).toEqual({ command: "keep" });
  }
});

test("commented JSONC host configs keep comments across install, update, and uninstall", async () => {
  const options = await fixture();
  const file = path.join(options.root, ".mcp.json");
  await writeFile(
    file,
    [
      "// user top comment",
      "{",
      '  "mcpServers": {',
      "    /* keep other servers */",
      '    "other": { "command": "keep", "note": "https://example.invalid//not-a-comment" },',
      '    "ast-mcp": { "env": { "CUSTOM": "1" } }, // trailing comment',
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  await install({ ...options, targets: ["claude"] });
  let text = await readFile(file, "utf8");
  expect(text).toContain("// user top comment");
  expect(text).toContain("/* keep other servers */");
  expect(text).toContain("// trailing comment");
  let parsed = Bun.JSONC.parse(text) as Record<string, any>;
  expect(parsed.mcpServers.other.command).toBe("keep");
  expect(parsed.mcpServers["ast-mcp"].env).toEqual({ CUSTOM: "1" });
  expect(parsed.mcpServers["ast-mcp"].command).toBeDefined();

  await update({ ...options, targets: ["claude"], transport: "http" });
  text = await readFile(file, "utf8");
  expect(text).toContain("// user top comment");
  expect(text).toContain("/* keep other servers */");
  parsed = Bun.JSONC.parse(text) as Record<string, any>;
  expect(parsed.mcpServers["ast-mcp"].url).toBeDefined();
  expect(parsed.mcpServers["ast-mcp"].env).toEqual({ CUSTOM: "1" });

  await uninstall({ ...options, targets: ["claude"] });
  text = await readFile(file, "utf8");
  expect(text).toContain("// user top comment");
  expect(text).toContain("/* keep other servers */");
  parsed = Bun.JSONC.parse(text) as Record<string, any>;
  expect(parsed.mcpServers.other.command).toBe("keep");
});

test("commented JSONC config without an existing section gains the managed entry", async () => {
  const options = await fixture();
  const file = path.join(options.root, ".mcp.json");
  await writeFile(
    file,
    ["// only a comment", "{", "  // inline", "}", ""].join("\n"),
  );
  await install({ ...options, targets: ["claude"] });
  const text = await readFile(file, "utf8");
  expect(text).toContain("// only a comment");
  const parsed = Bun.JSONC.parse(text) as Record<string, any>;
  expect(parsed.mcpServers["ast-mcp"].command).toBeDefined();
});

test("commented JSONC with a trailing comment before the closing brace installs cleanly", async () => {
  const options = await fixture();
  const file = path.join(options.root, ".mcp.json");
  await writeFile(
    file,
    [
      "{",
      '  "mcpServers": {',
      '    "other": { "command": "keep" } // trailing comment',
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  await install({ ...options, targets: ["claude"] });
  const text = await readFile(file, "utf8");
  expect(text).toContain("// trailing comment");
  const parsed = Bun.JSONC.parse(text) as Record<string, any>;
  expect(parsed.mcpServers.other.command).toBe("keep");
  expect(parsed.mcpServers["ast-mcp"].command).toBeDefined();
});

test("custom legacy hook scripts survive refresh, uninstall and malformed settings", async () => {
  for (const target of ["codex", "claude", "copilot"] as const) {
    const options = await fixture();
    const base = path.join(
      options.root,
      target === "codex"
        ? ".codex"
        : target === "claude"
          ? ".claude"
          : ".github",
    );
    const script = path.join(base, "hooks/ast-mcp.ts");
    const settings = path.join(
      base,
      target === "codex"
        ? "hooks.json"
        : target === "claude"
          ? "settings.json"
          : "hooks/ast-mcp.json",
    );
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(script, "// customized user hook\n");
    await writeFile(settings, "invalid {");
    await expect(install({ ...options, targets: [target] })).rejects.toThrow();
    expect(await readFile(script, "utf8")).toBe("// customized user hook\n");
    const legacyCommand = `bun ${JSON.stringify(script)}`;
    const event = target === "copilot" ? "preToolUse" : "PreToolUse";
    await writeFile(
      settings,
      JSON.stringify({
        hooks: {
          [event]:
            target === "copilot"
              ? [{ type: "command", command: legacyCommand }]
              : [{ hooks: [{ type: "command", command: legacyCommand }] }],
        },
      }),
    );
    await install({ ...options, targets: [target] });
    const configured = JSON.parse(await readFile(settings, "utf8"));
    if (target !== "copilot") {
      configured.hooks[event]
        .at(-1)
        .hooks.push({ type: "command", command: "echo custom-child" });
      await writeFile(settings, JSON.stringify(configured));
    }
    await update({ ...options, targets: [target] });
    await uninstall({ ...options, targets: [target] });
    expect(await readFile(settings, "utf8")).toContain(
      JSON.stringify(legacyCommand).slice(1, -1),
    );
    if (target !== "copilot")
      expect(await readFile(settings, "utf8")).toContain("custom-child");
    expect(await readFile(script, "utf8")).toBe("// customized user hook\n");
  }
});

test("global selected modern profiles restore owned policy after profile switches", async () => {
  const options = await fixture();
  const base = process.env.CODEX_HOME!;
  const bin = path.join(options.home, "bin");
  await mkdir(base, { recursive: true });
  await mkdir(bin);
  const executable = path.join(
    bin,
    process.platform === "win32" ? "ast-mcp.cmd" : "ast-mcp",
  );
  await writeFile(executable, "");
  await chmod(executable, 0o755);
  const config = path.join(base, "config.toml");
  await writeFile(config, 'profile = "safe"\n');
  const safe = path.join(base, "safe.config.toml");
  const other = path.join(base, "other.config.toml");
  await writeFile(
    safe,
    'model = "keep"\n[approval_policy.granular]\nrules = false\nmcp_elicitations = false\n',
  );
  await writeFile(other, 'approval_policy = "never"\n');
  const global = {
    ...options,
    scope: "global" as const,
    targets: ["codex"] as ["codex"],
    globalBinDirectories: [bin],
  };
  await install(global);
  expect(
    (Bun.TOML.parse(await readFile(safe, "utf8")) as any).approval_policy
      .granular.mcp_elicitations,
  ).toBeTrue();
  await writeFile(
    safe,
    (await readFile(safe, "utf8")).replace(
      'model = "keep"',
      'model = "user-edit"',
    ),
  );
  await writeFile(
    config,
    (await readFile(config, "utf8")).replace(
      'profile = "safe"',
      'profile = "other"',
    ),
  );
  await update(global);
  expect(
    (Bun.TOML.parse(await readFile(other, "utf8")) as any).approval_policy
      .granular.mcp_elicitations,
  ).toBeTrue();
  await uninstall(global);
  const restored = Bun.TOML.parse(await readFile(safe, "utf8")) as any;
  expect(restored.approval_policy).toEqual({
    granular: { rules: false, mcp_elicitations: false },
  });
  expect(restored.model).toBe("user-edit");
  expect(
    (Bun.TOML.parse(await readFile(other, "utf8")) as any).approval_policy,
  ).toBe("never");
  expect(await readFile(config, "utf8")).not.toContain("ast-mcp:profile-file");
});

test("local and global base policies restore after installer roundtrips", async () => {
  for (const scope of ["local", "global"] as const) {
    const options = await fixture();
    const base =
      scope === "local"
        ? path.join(options.root, ".codex")
        : process.env.CODEX_HOME!;
    await mkdir(base, { recursive: true });
    const config = path.join(base, "config.toml");
    const original =
      'approval_policy = "never"\n[profiles.safe]\nmodel = "keep"\napproval_policy = "never"\n';
    await writeFile(config, original);
    const bin = path.join(options.home, "bin");
    await mkdir(bin);
    const binary = path.join(
      bin,
      process.platform === "win32" ? "ast-mcp.cmd" : "ast-mcp",
    );
    await writeFile(binary, "");
    await chmod(binary, 0o755);
    const installation = {
      ...options,
      scope,
      targets: ["codex"] as ["codex"],
      globalBinDirectories: [bin],
    };
    await install(installation);
    await update(installation);
    await uninstall(installation);
    expect(Bun.TOML.parse(await readFile(config, "utf8"))).toEqual(
      Bun.TOML.parse(original),
    );
  }
});

test("Copilot tools edits survive update and uninstall with a complete launch", async () => {
  const options = await fixture();
  const installation = { ...options, targets: ["copilot"] as ["copilot"] };
  await install(installation);
  const file = path.join(options.root, ".github/mcp.json");
  const value = JSON.parse(await readFile(file, "utf8"));
  value.mcpServers["ast-mcp"].tools = ["file_read"];
  await writeFile(file, JSON.stringify(value));
  await update(installation);
  await uninstall(installation);
  const retained = JSON.parse(await readFile(file, "utf8")).mcpServers[
    "ast-mcp"
  ];
  expect(retained.tools).toEqual(["file_read"]);
  expect(typeof retained.command).toBe("string");
  expect(retained.command.length).toBeGreaterThan(0);
});

test("Copilot tools deletion stays absent across updates and transport transitions", async () => {
  for (const initialTransport of ["stdio", "http"] as const) {
    const options = await fixture();
    const file = path.join(options.root, ".github/mcp.json");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({
        mcpServers: {
          "ast-mcp": {
            command: "original",
            args: ["custom"],
            tools: ["file_read"],
          },
        },
      }),
    );
    const installation = { ...options, targets: ["copilot"] as ["copilot"] };
    await install({ ...installation, transport: initialTransport });
    const value = JSON.parse(await readFile(file, "utf8"));
    delete value.mcpServers["ast-mcp"].tools;
    await writeFile(file, JSON.stringify(value));
    for (const transport of [
      initialTransport === "stdio" ? "http" : "stdio",
      initialTransport,
    ] as const) {
      await update({ ...installation, transport });
      expect(
        Object.hasOwn(
          JSON.parse(await readFile(file, "utf8")).mcpServers["ast-mcp"],
          "tools",
        ),
      ).toBeFalse();
    }
    await uninstall(installation);
    expect(
      JSON.parse(await readFile(file, "utf8")).mcpServers["ast-mcp"],
    ).toEqual({ command: "original", args: ["custom"] });
  }
});

test("customized hook registrations retain fields after update and uninstall", async () => {
  for (const target of ["codex", "claude", "copilot"] as const) {
    const options = await fixture();
    const installation = { ...options, targets: [target] };
    await install(installation);
    const base = path.join(
      options.root,
      target === "codex"
        ? ".codex"
        : target === "claude"
          ? ".claude"
          : ".github",
    );
    const file = path.join(
      base,
      target === "codex"
        ? "hooks.json"
        : target === "claude"
          ? "settings.json"
          : "hooks/ast-mcp.json",
    );
    const event = target === "copilot" ? "preToolUse" : "PreToolUse";
    const document = JSON.parse(await readFile(file, "utf8"));
    const registration = document.hooks[event][0];
    registration.matcher = "custom-matcher";
    registration.metadata = { user: "keep" };
    if (target === "copilot") registration.timeoutSec = 45;
    else {
      registration.hooks[0].timeout = 45;
      registration.hooks[0].metadata = { child: "keep" };
    }
    await writeFile(file, JSON.stringify(document));
    await update(installation);
    let actual = JSON.parse(await readFile(file, "utf8")).hooks[event];
    expect(actual).toHaveLength(1);
    expect(actual[0]).toEqual(registration);
    await uninstall(installation);
    actual = JSON.parse(await readFile(file, "utf8")).hooks[event];
    expect(actual).toHaveLength(1);
    expect(actual[0]).toEqual(registration);
  }
});
test("imported Copilot entries without tools keep their absence", async () => {
  const options = await fixture();
  const file = path.join(options.root, ".github/mcp.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({ mcpServers: { "ast-mcp": { command: "original" } } }),
  );
  const installation = { ...options, targets: ["copilot"] as ["copilot"] };
  await install(installation);
  expect(
    JSON.parse(await readFile(file, "utf8")).mcpServers["ast-mcp"].tools,
  ).toBeUndefined();
  await update(installation);
  expect(
    JSON.parse(await readFile(file, "utf8")).mcpServers["ast-mcp"].tools,
  ).toBeUndefined();
  await uninstall(installation);
  expect(
    JSON.parse(await readFile(file, "utf8")).mcpServers["ast-mcp"],
  ).toEqual({ command: "original" });
});

test("duplicate untouched factory registrations collapse without dropping customized entries", async () => {
  for (const target of ["codex", "copilot"] as const) {
    const options = await fixture();
    const installation = { ...options, targets: [target] };
    await install(installation);
    const file = path.join(
      options.root,
      target === "codex" ? ".codex/hooks.json" : ".github/hooks/ast-mcp.json",
    );
    const event = target === "codex" ? "PreToolUse" : "preToolUse";
    const document = JSON.parse(await readFile(file, "utf8"));
    document.hooks[event].push(structuredClone(document.hooks[event][0]));
    await writeFile(file, JSON.stringify(document));
    await update(installation);
    expect(JSON.parse(await readFile(file, "utf8")).hooks[event]).toHaveLength(
      1,
    );
    await uninstall(installation);
    expect(JSON.parse(await readFile(file, "utf8")).hooks).toBeUndefined();
  }
});

test("unknown ast-named hook paths never acquire installer ownership", async () => {
  for (const target of ["codex", "claude", "copilot"] as const) {
    const options = await fixture();
    const base = path.join(
      options.root,
      target === "codex"
        ? ".codex"
        : target === "claude"
          ? ".claude"
          : ".github",
    );
    const file = path.join(
      base,
      target === "codex"
        ? "hooks.json"
        : target === "claude"
          ? "settings.json"
          : "hooks/ast-mcp.json",
    );
    await mkdir(path.dirname(file), { recursive: true });
    const event = target === "copilot" ? "preToolUse" : "PreToolUse";
    const command = 'bun "/custom/hooks/ast-mcp.ts" hook';
    const registration =
      target === "copilot"
        ? { type: "command", command }
        : { matcher: ".*", hooks: [{ type: "command", command }] };
    await writeFile(
      file,
      JSON.stringify({ hooks: { [event]: [registration] } }),
    );
    const installation = { ...options, targets: [target] };
    await install(installation);
    await update(installation);
    let hooks = JSON.parse(await readFile(file, "utf8")).hooks[event];
    expect(hooks).toHaveLength(2);
    expect(hooks[0]).toEqual(registration);
    await uninstall(installation);
    hooks = JSON.parse(await readFile(file, "utf8")).hooks[event];
    expect(hooks).toEqual([registration]);
  }
});
test("explicit hook factory field deletion survives refresh and uninstall", async () => {
  for (const target of ["codex", "copilot"] as const) {
    const options = await fixture();
    const installation = { ...options, targets: [target] };
    await install(installation);
    const file = path.join(
      options.root,
      target === "codex" ? ".codex/hooks.json" : ".github/hooks/ast-mcp.json",
    );
    const event = target === "codex" ? "PreToolUse" : "preToolUse";
    const document = JSON.parse(await readFile(file, "utf8"));
    delete document.hooks[event][0].matcher;
    if (target === "copilot") delete document.hooks[event][0].timeoutSec;
    else delete document.hooks[event][0].hooks[0].timeout;
    await writeFile(file, JSON.stringify(document));
    await update(installation);
    expect(JSON.parse(await readFile(file, "utf8")).hooks[event]).toEqual(
      document.hooks[event],
    );
    await uninstall(installation);
    expect(JSON.parse(await readFile(file, "utf8")).hooks[event]).toEqual(
      document.hooks[event],
    );
  }
});
test.each([...new Set<NodeJS.Platform>([process.platform, "win32"])])(
  "migrates verified package hooks without claiming factory-shaped user hooks on %s",
  async (platform) => {
    const windows = platform === "win32";
    if (windows) process.env.PATHEXT = ".EXE;.CMD";
    for (const target of ["codex", "copilot"] as const) {
      const fixtureOptions = await fixture();
      const root = await realpath(fixtureOptions.root);
      const options = { ...fixtureOptions, root, platform };
      const file = path.join(
        root,
        target === "codex" ? ".codex/hooks.json" : ".github/hooks/ast-mcp.json",
      );
      await mkdir(path.dirname(file), { recursive: true });

      const packageName = "@mwillbanks/ast-mcp";
      const nativeName = `${packageName}-${windows ? "windows" : platform}-${process.arch}`;
      const shim = `./node_modules/.bin/ast-mcp${windows ? ".CMD" : ""}`;
      const bun = `./node_modules/.bin/ast-mcp-bun${windows ? ".CMD" : ""}`;
      const native = `./node_modules/${nativeName}/ast-mcp${windows ? ".exe" : ""}`;
      const previousBun = windows
        ? bun.replace(/\.CMD$/u, ".cmd").replaceAll("/", "\\")
        : bun;
      const previousNative = windows
        ? native.replace(/\.exe$/u, ".EXE")
        : native;
      // Upgrade removes the prior binary before the installer refreshes its hooks.
      const retiredNative = previousNative.replace(
        /ast-mcp(?=(?:\.exe)?$)/iu,
        "ast-mcp-bytecode",
      );
      for (const entry of [shim, bun, native]) {
        const executable = path.resolve(root, entry);
        await mkdir(path.dirname(executable), { recursive: true });
        await writeFile(executable, "");
        await chmod(executable, 0o755);
      }
      const main = path.join(root, "node_modules", packageName);
      await mkdir(main, { recursive: true });
      await writeFile(
        path.join(main, "package.json"),
        JSON.stringify({
          name: packageName,
          version: "1.2.3",
          optionalDependencies: { [nativeName]: "1.2.3" },
        }),
      );
      await writeFile(
        path.join(root, "node_modules", nativeName, "package.json"),
        JSON.stringify({ name: nativeName, version: "1.2.3" }),
      );

      const event = target === "codex" ? "PreToolUse" : "preToolUse";
      const factory = (command: string) =>
        target === "copilot"
          ? {
              command,
              matcher: "bash|powershell|edit|create",
              timeoutSec: 10,
              type: "command",
            }
          : {
              matcher: ".*",
              hooks: [
                {
                  command,
                  statusMessage: "Enforcing ast-mcp writes",
                  timeout: 10,
                  type: "command",
                },
              ],
            };
      const quotedHook = (entry: string) => `${JSON.stringify(entry)} hook`;
      const custom = [
        factory(quotedHook("/custom/ast-mcp-bun")),
        factory(quotedHook("/custom/ast-mcp.exe")),
        factory(quotedHook("/custom/ast-mcp-bytecode.exe")),
        { ...factory(quotedHook(retiredNative)), matcher: "user-defined" },
        ...(!windows ? [factory(quotedHook(bun.replace(/bun$/u, "BUN")))] : []),
      ];
      const factoryHooks = [
        factory('bun "/legacy/ast-mcp.ts" hook'),
        factory(quotedHook(previousBun)),
        factory(quotedHook(previousNative)),
        factory(quotedHook(retiredNative)),
      ];
      await writeFile(
        file,
        JSON.stringify({ hooks: { [event]: [...custom, ...factoryHooks] } }),
      );
      const installation = { ...options, targets: [target] };
      await update(installation);
      const expected = [
        ...custom,
        factory(quotedHook(Bun.which("node") ? shim : bun)),
      ];
      const current = JSON.parse(await readFile(file, "utf8"));
      expect(current.hooks[event]).toEqual(expected);
      await update(installation);
      expect(JSON.parse(await readFile(file, "utf8")).hooks[event]).toEqual(
        expected,
      );

      current.hooks[event] = [
        ...custom,
        factory(quotedHook(previousNative)),
        factory(quotedHook(retiredNative)),
      ];
      await writeFile(file, JSON.stringify(current));
      await uninstall(installation);
      expect(JSON.parse(await readFile(file, "utf8")).hooks[event]).toEqual(
        custom,
      );
    }
  },
);

test("unrecognized sidecars block refresh and survive uninstall without mutation", async () => {
  for (const target of ["claude", "copilot"] as const) {
    for (const receipt of [
      '{"notes":"unrelated user data"}\n',
      '{"version":99,"before":null,"installed":{"command":"managed"}}\n',
      '{"before":{"command":42},"installed":{"command":"managed"}}\n',
      "not JSON\n",
    ]) {
      const options = await fixture();
      const file = path.join(
        options.root,
        target === "claude" ? ".mcp.json" : ".github/mcp.json",
      );
      await mkdir(path.dirname(file), { recursive: true });
      const original =
        '{ "mcpServers": { "ast-mcp": { "command": "original" } } }\n';
      await writeFile(file, original);
      const sidecar = file + ".ast-mcp.json";
      await writeFile(sidecar, receipt);
      if (process.platform !== "win32") await chmod(sidecar, 0o640);
      const mode = (await stat(sidecar)).mode;
      const installation = { ...options, targets: [target] };
      await expect(update(installation)).rejects.toThrow(
        "not owned by ast-mcp",
      );
      expect(await readFile(file, "utf8")).toBe(original);
      expect(await readFile(sidecar, "utf8")).toBe(receipt);
      expect((await stat(sidecar)).mode).toBe(mode);
      await uninstall(installation);
      expect(await readFile(file, "utf8")).toBe(original);
      expect(await readFile(sidecar, "utf8")).toBe(receipt);
      expect((await stat(sidecar)).mode).toBe(mode);
    }
  }
});
test("VS Code sidecar collision is rejected before Copilot configuration changes", async () => {
  const options = await fixture();
  const primary = path.join(options.root, ".github/mcp.json");
  const vscode = path.join(options.root, ".vscode/mcp.json");
  await mkdir(path.dirname(primary), { recursive: true });
  await mkdir(path.dirname(vscode), { recursive: true });
  const original = '{"mcpServers":{"ast-mcp":{"command":"original"}}}\n';
  await writeFile(primary, original);
  await writeFile(vscode + ".ast-mcp.json", '{"user":"keep"}\n');
  await expect(update({ ...options, targets: ["copilot"] })).rejects.toThrow(
    "not owned by ast-mcp",
  );
  expect(await readFile(primary, "utf8")).toBe(original);
  expect(await readFile(vscode + ".ast-mcp.json", "utf8")).toBe(
    '{"user":"keep"}\n',
  );
});

test("commented JSONC shapes install cleanly: trailing comma, block-only, and empty objects", async () => {
  const shapes = [
    {
      name: "trailing comma with escaped string and primitive members",
      content: [
        "{",
        '  "version": 1, // primitive member',
        '  "mcpServers": {',
        '    "other": { "command": "keep", "timeout": 45000, "note": "esc \\" // not a comment" }, // trailing comment',
        "  }",
        "}",
        "",
      ].join("\n"),
      kept: "// trailing comment",
      other: true,
    },
    {
      name: "block-comment-only object",
      content: ["{", '  "mcpServers": { /* only a comment */ }', "}", ""].join(
        "\n",
      ),
      kept: "/* only a comment */",
      other: false,
    },
    {
      name: "empty commented object",
      content: [
        "// top",
        "{",
        '  "mcpServers": {',
        "    // nothing yet",
        "  }",
        "}",
        "",
      ].join("\n"),
      kept: "// nothing yet",
      other: false,
    },
  ];
  for (const shape of shapes) {
    const options = await fixture();
    const file = path.join(options.root, ".mcp.json");
    await writeFile(file, shape.content);
    await install({ ...options, targets: ["claude"] });
    const text = await readFile(file, "utf8");
    expect(text).toContain(shape.kept);
    const parsed = Bun.JSONC.parse(text) as Record<string, any>;
    if (shape.other) {
      expect(parsed.mcpServers.other.command).toBe("keep");
      expect(parsed.mcpServers.other.timeout).toBe(45000);
      expect(parsed.version).toBe(1);
    }
    expect(parsed.mcpServers["ast-mcp"].command).toBeDefined();
  }
});

test("commented JSONC the patcher cannot restructure is refused and left unchanged", async () => {
  const options = await fixture();
  const file = path.join(options.root, ".mcp.json");
  // Valid JSONC, but mcpServers is not an object: the text patch throws and
  // commentedPatch refuses rather than writing a corrupt config.
  const original = ["{", '  "mcpServers": 42 // not an object', "}", ""].join(
    "\n",
  );
  await writeFile(file, original);
  await expect(install({ ...options, targets: ["claude"] })).rejects.toThrow(
    "Refusing to rewrite commented JSONC config",
  );
  expect(await readFile(file, "utf8")).toBe(original);
});

test("commented VS Code servers config gains the managed entry and keeps comments", async () => {
  const options = await fixture();
  const file = path.join(options.root, ".vscode/mcp.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    [
      "// vscode comment",
      "{",
      '  "servers": {',
      '    "other": { "command": "keep" } // other comment',
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  await install({ ...options, targets: ["copilot"] });
  const text = await readFile(file, "utf8");
  expect(text).toContain("// vscode comment");
  expect(text).toContain("// other comment");
  const parsed = Bun.JSONC.parse(text) as Record<string, any>;
  expect(parsed.servers.other.command).toBe("keep");
  expect(parsed.servers["ast-mcp"].command).toBeDefined();
});

test("commented Copilot hooks gain version and managed hook across install and update", async () => {
  const options = await fixture();
  const file = path.join(options.root, ".github/hooks/ast-mcp.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    [
      "// hooks comment",
      "{",
      '  "hooks": {',
      '    "preToolUse": [{ "type": "command", "command": "custom-cmd", "matcher": "bash" }]',
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  const installation = { ...options, targets: ["copilot"] as ["copilot"] };
  await install(installation);
  let text = await readFile(file, "utf8");
  expect(text).toContain("// hooks comment");
  let parsed = Bun.JSONC.parse(text) as Record<string, any>;
  expect(parsed.version).toBe(1);
  expect(parsed.hooks.preToolUse).toHaveLength(2);
  await update(installation);
  text = await readFile(file, "utf8");
  expect(text).toContain("// hooks comment");
  parsed = Bun.JSONC.parse(text) as Record<string, any>;
  expect(parsed.version).toBe(1);
  expect(parsed.hooks.preToolUse).toHaveLength(2);
  expect(parsed.hooks.preToolUse[0].command).toBe("custom-cmd");
});

test("commented JSONC uninstall deletes or retains entries across member positions", async () => {
  const variants = [
    {
      name: "ast-mcp after other",
      astFirst: false,
      only: false,
      customize: false,
      hookCustom: false,
    },
    {
      name: "ast-mcp before other",
      astFirst: true,
      only: false,
      customize: false,
      hookCustom: true,
    },
    {
      name: "ast-mcp alone and customized",
      astFirst: false,
      only: true,
      customize: true,
      hookCustom: false,
    },
    {
      name: "ast-mcp alone deletes the section",
      astFirst: false,
      only: true,
      customize: false,
      hookCustom: false,
    },
  ] as const;
  for (const variant of variants) {
    const options = await fixture();
    const file = path.join(options.root, ".mcp.json");
    const installation = { ...options, targets: ["claude"] as ["claude"] };
    await install(installation);
    const installed = JSON.parse(await readFile(file, "utf8"));
    const managed = variant.customize
      ? { ...installed.mcpServers["ast-mcp"], custom: "keep-me" }
      : installed.mcpServers["ast-mcp"];
    const members = [
      ['"ast-mcp"', JSON.stringify(managed)],
      ['"other"', JSON.stringify({ command: "keep" })],
    ];
    const ordered = variant.only
      ? members.slice(0, 1)
      : variant.astFirst
        ? members
        : members.toReversed();
    await writeFile(
      file,
      [
        "// user comment",
        "{",
        '  "mcpServers": {',
        ...ordered.map(([key, value]) => `    ${key}: ${value}, // entry`),
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    const settings = path.join(options.root, ".claude/settings.json");
    const hooks = JSON.parse(await readFile(settings, "utf8"));
    if (variant.hookCustom)
      hooks.hooks.PreToolUse.push({
        matcher: "custom",
        hooks: [{ type: "command", command: "echo custom" }],
      });
    await writeFile(settings, `// hooks comment\n${JSON.stringify(hooks)}`);

    await uninstall(installation);

    const text = await readFile(file, "utf8");
    expect(text).toContain("// user comment");
    const parsed = Bun.JSONC.parse(text) as Record<string, any>;
    if (variant.customize) {
      expect(parsed.mcpServers["ast-mcp"].custom).toBe("keep-me");
      expect(parsed.mcpServers["ast-mcp"].command).toBeDefined();
    } else if (variant.only) {
      expect(parsed.mcpServers).toBeUndefined();
    } else {
      expect(parsed.mcpServers["ast-mcp"]).toBeUndefined();
      expect(parsed.mcpServers.other.command).toBe("keep");
    }
    const hooksText = await readFile(settings, "utf8");
    expect(hooksText).toContain("// hooks comment");
    const parsedHooks = Bun.JSONC.parse(hooksText) as Record<string, any>;
    if (variant.hookCustom)
      expect(parsedHooks.hooks.PreToolUse).toEqual([
        {
          matcher: "custom",
          hooks: [{ type: "command", command: "echo custom" }],
        },
      ]);
    else expect(parsedHooks.hooks).toBeUndefined();
  }
});

test("installer rejects invalid transport, service on stdio, and mixed existing transports", async () => {
  const options = await fixture();
  await expect(
    install({
      ...options,
      targets: ["claude"],
      transport: "bogus" as never,
    }),
  ).rejects.toThrow('Invalid transport "bogus"');
  await expect(
    install({
      ...options,
      targets: ["claude"],
      transport: "stdio",
      service: true,
    }),
  ).rejects.toThrow("--service requires --transport http");

  await install({ ...options, targets: ["claude"], transport: "http" });
  await install({ ...options, targets: ["copilot"], transport: "stdio" });
  await expect(
    update({ ...options, targets: ["claude", "copilot"] }),
  ).rejects.toThrow("mixed transports");
});

test("global Copilot uninstall without installed files succeeds", async () => {
  const options = await fixture();
  const bin = path.join(options.home, "bin");
  await mkdir(bin, { recursive: true });
  const executable = path.join(
    bin,
    process.platform === "win32" ? "ast-mcp.cmd" : "ast-mcp",
  );
  await writeFile(executable, "");
  await chmod(executable, 0o755);
  await uninstall({
    ...options,
    scope: "global",
    targets: ["copilot"],
    globalBinDirectories: [bin],
  });
});

test("a directory at the launch receipt path blocks install without changes", async () => {
  const options = await fixture();
  const file = path.join(options.root, ".mcp.json");
  const original = '{ "mcpServers": { "other": { "command": "keep" } } }\n';
  await writeFile(file, original);
  await mkdir(file + ".ast-mcp.json");
  await expect(install({ ...options, targets: ["claude"] })).rejects.toThrow(
    "not owned by ast-mcp",
  );
  expect(await readFile(file, "utf8")).toBe(original);
});

test("Windows global entry resolution honors the configured bin directory", async () => {
  const options = await fixture();
  const bin = path.join(options.home, "bin");
  await mkdir(bin, { recursive: true });
  const executable = path.join(bin, "ast-mcp.exe");
  await writeFile(executable, "");
  await chmod(executable, 0o755);
  const base = {
    ...options,
    scope: "global" as const,
    targets: ["codex"] as ["codex"],
    platform: "win32" as NodeJS.Platform,
    globalBinDirectories: [bin],
  };
  await install({ ...base, cliEntry: executable });
  // A cliEntry outside every configured bin directory is not preferred; with
  // no alias in the directory either, resolution fails closed.
  const emptyBin = path.join(options.home, "empty-bin");
  await mkdir(emptyBin, { recursive: true });
  await expect(
    install({
      ...base,
      globalBinDirectories: [emptyBin],
      cliEntry: executable,
    }),
  ).rejects.toThrow("No executable global ast-mcp");
});
