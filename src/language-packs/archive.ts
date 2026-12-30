import { createHash } from "node:crypto";
import { open, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { pumpBytes } from "../runtime/bounded-bytes.ts";
import { setupPackage, type PackDescriptor } from "./catalog.ts";

const maxArchiveBytes = 16 * 1024 * 1024;

export async function verifiedPackArchive(
  url: string,
  integrity: string,
  signal: AbortSignal,
  destination: string,
): Promise<void> {
  signal.throwIfAborted();
  const file = await open(destination, "wx", 0o600);
  try {
    const digest = createHash("sha512");
    try {
      const response = await fetch(url, { redirect: "error", signal });
      if (!response.ok || !response.body) {
        void response.body?.cancel().catch(() => {});
        throw new Error(
          `Language pack archive request failed with HTTP ${response.status}`,
        );
      }
      await pumpBytes(
        response.body,
        {
          signal,
          limit: maxArchiveBytes,
          overflow: () =>
            new Error("Language pack archive exceeds its size budget"),
        },
        async (view) => {
          digest.update(view);
          await file.writeFile(view, { signal });
        },
      );
    } finally {
      await file.close();
    }
    signal.throwIfAborted();
    if (digest.digest("base64") !== integrity)
      throw new Error("Language pack archive integrity mismatch");
  } catch (error) {
    await unlink(destination);
    throw error;
  }
}

/** Bun inflates the verified files once, checking gzip trailers during extraction. */
export async function stagePackWithBun(
  stage: string,
  descriptor: PackDescriptor,
  signal: AbortSignal,
  setupDescriptor: Readonly<typeof setupPackage> = setupPackage,
): Promise<string> {
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const downloads = [
    verifiedPackArchive(
      descriptor.url,
      descriptor.integrity,
      combined,
      path.join(stage, "grammar.tgz"),
    ),
    verifiedPackArchive(
      setupDescriptor.url,
      setupDescriptor.integrity,
      combined,
      path.join(stage, "setup.tgz"),
    ),
  ];
  try {
    await Promise.all(downloads);
  } catch (error) {
    controller.abort(error);
    await Promise.allSettled(downloads);
    throw error;
  }
  const manifest = {
    name: "ast-mcp-language-pack-stage",
    private: true,
    dependencies: {
      [descriptor.packageName]: "file:./grammar.tgz",
      [setupDescriptor.packageName]: "file:./setup.tgz",
    },
    overrides: { [setupDescriptor.packageName]: "file:./setup.tgz" },
    trustedDependencies: [],
  };
  const configPath = path.join(stage, "bunfig.toml");
  await Promise.all([
    writeFile(path.join(stage, "package.json"), JSON.stringify(manifest), {
      mode: 0o600,
    }),
    writeFile(
      configPath,
      '[install]\nregistry = "https://registry.npmjs.org"\n',
      { mode: 0o600 },
    ),
  ]);
  signal.throwIfAborted();
  const child = Bun.spawn(
    [
      process.execPath,
      "install",
      `--config=${configPath}`,
      "--offline",
      "--ignore-scripts",
      "--no-progress",
      "--backend=copyfile",
      "--linker=hoisted",
    ],
    {
      cwd: stage,
      env: {
        BUN_BE_BUN: "1",
        BUN_INSTALL_CACHE_DIR: path.join(stage, "cache"),
        XDG_CONFIG_HOME: stage,
        USERPROFILE: stage,
        ...(process.platform === "win32" && {
          SystemRoot: process.env.SystemRoot,
        }),
      },
      signal,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  // Abort signals Bun to stop. Join the writer before its owner removes staging.
  const status = await child.exited;
  signal.throwIfAborted();
  if (status !== 0)
    throw new Error(
      `The scripts-disabled Bun language pack install exited with status ${status}`,
    );
  return path.join(
    stage,
    "node_modules",
    descriptor.packageName,
    descriptor.packagePath,
  );
}
