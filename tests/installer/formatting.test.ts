import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { globalConfigPath, resolveConfig } from "../../src/config";
import { install, update } from "../../src/installer";

test.each(["local", "global"] as const)(
  "new %s installs omit formatting config and updates preserve user edits",
  async (scope) => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "ast-mcp-installer-config-"),
    );
    const home = path.join(root, "home");
    await mkdir(path.join(root, ".git"));
    await mkdir(home);
    const bin = path.join(home, "bin");
    await mkdir(bin);
    const alias = path.join(
      bin,
      process.platform === "win32" ? "ast-mcp.cmd" : "ast-mcp",
    );
    const entry = path.resolve(import.meta.dir, "../../bin/ast-mcp.ts");
    await writeFile(
      alias,
      process.platform === "win32"
        ? `@echo off\r\n"${process.execPath}" "${entry}" %*\r\n`
        : `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(entry)} "$@"\n`,
    );
    await chmod(alias, 0o755);
    const options = {
      root,
      home,
      scope,
      globalBinDirectories: [bin],
      targets: ["codex"] as const,
    };
    const configPath =
      scope === "local"
        ? path.join(root, "ast-mcp.toml")
        : globalConfigPath({ home, env: {} });
    try {
      await install({ ...options, targets: [...options.targets] });
      const source = await readFile(configPath, "utf8");
      expect(source).not.toContain("[formatting]");
      const config = await resolveConfig({
        cwd: scope === "local" ? root : home,
        home,
        env: {},
      });
      expect("formatting" in config).toBeFalse();
      expect(config.safety.requireHash).toBeTrue();
      const explicit = source.replace(
        "require_hash = true",
        "require_hash = false",
      );
      await writeFile(configPath, explicit);
      await update({ ...options, targets: [...options.targets] });
      expect(await readFile(configPath, "utf8")).toBe(explicit);
      expect(
        (
          await resolveConfig({
            cwd: scope === "local" ? root : home,
            home,
            env: {},
          })
        ).safety.requireHash,
      ).toBeFalse();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);
