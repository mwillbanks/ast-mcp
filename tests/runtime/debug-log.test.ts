import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { resolveConfig, withResolvedConfig } from "../../src/config";
import { WorkspaceRegistry } from "../../src/intelligence/workspace/registry";
import { managedStorageFilter } from "../../src/intelligence/workspace/storage";
import {
  inspectDebugLog,
  openDebugLog,
  localFailure,
} from "../../src/runtime/debug-log";
import { resolveWorkspacePath } from "../../src/runtime/paths";
import { createMockTime, deferred, MOCK_EPOCH } from "../support/mock-time";

let home: string;
let directory: string;
beforeEach(async () => {
  createMockTime();
  home = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-private-"));
  directory = path.join(home, ".local/state/ast-mcp/logs");
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});
const options = () => ({ enabled: true, home, env: {} });
async function read() {
  const files = (await readdir(directory)).filter((file) =>
    file.endsWith(".ndjson"),
  );
  return (
    await Promise.all(
      files.map((file) => readFile(path.join(directory, file), "utf8")),
    )
  ).join("");
}

test.skipIf(process.platform === "win32")(
  "failed segment rename retires the inode without a second name or active slot",
  async () => {
    const log = await openDebugLog({
      ...options(),
      retire: async () => {
        throw Object.assign(new Error(), { code: "ENOSPC" });
      },
    });
    await log.close();
    const files = await readdir(directory);
    expect(files).toHaveLength(1);
    const metadata = await lstat(path.join(directory, files[0]!));
    expect(metadata.nlink).toBe(1);
    expect(metadata.mode & 0o777).toBe(0o400);
    expect((await inspectDebugLog(options())).enabled).toBe(false);
    const next = await openDebugLog({ ...options(), retainedBytes: 0 });
    expect(next.enabled).toBe(true);
    await next.close();
    expect(await readdir(directory)).toEqual([]);
  },
);

test("credential-shaped filenames never survive path or stack projection", () => {
  for (const value of [
    "eyJoaW50IjoiYWJjIn0.eyJ1c2VyIjoiZGVtbyJ9.dGVzdC1zaWduYXR1cmU",
    [
      Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url"),
      Buffer.from(JSON.stringify({})).toString("base64url"),
      "synthetic_signature_with_separators",
    ].join("."),
    "xoxb-12345-67890-abcdefghij",
    "sk_live_" + "fixture".repeat(4),
  ]) {
    const error = Object.assign(new Error("untrusted"), {
      path: path.join(home, value + ".ts"),
    });
    error.stack = "TypeError\n    at parse (/pkg/" + value + ".ts:22:13)";
    const projected = localFailure(error);
    expect(projected.path).toBeUndefined();
    expect(projected.stack).toBeUndefined();
    expect(JSON.stringify(projected)).not.toContain(value);
  }
});

test("private error projection retains locations without free text or credentials", () => {
  const marker = "SECRET_MARKER";
  const cause = Object.assign(new Error(marker), {
    path: path.join(home, marker),
    errno: -2,
    syscall: "open",
    code: "ENOENT",
  });
  cause.stack =
    marker +
    "\n    at readFile (/package/src/runtime/file-read.ts:47:2)\n    at leak (https://user:" +
    marker +
    "@host/file.ts:2:2)";
  const error = Object.assign(new Error(marker, { cause }), {
    path: path.join(home, "missing.ts"),
    details: { patch: marker },
  });
  const failure = localFailure(error);
  expect(failure.path).toBe(error.path);
  expect(failure.causes?.[0]).toMatchObject({
    errno: -2,
    syscall: "open",
    code: "ENOENT",
  });
  expect(failure.causes?.[0]?.stack).toContain("file-read.ts");
  expect(JSON.stringify(failure)).not.toContain(marker);
});

test.skipIf(process.platform === "win32")(
  "off creates nothing; active private files are distinct, protected and discoverable only locally",
  async () => {
    const off = await openDebugLog({ ...options(), enabled: false });
    off.write({ event: "startup" });
    await off.close();
    expect(await readdir(home)).toEqual([]);
    const [one, two] = await Promise.all([
      openDebugLog(options()),
      openDebugLog(options()),
    ]);
    try {
      expect(one.enabled).toBe(true);
      const active = await inspectDebugLog(options());
      expect(active.enabled).toBe(true);
      expect(active.files).toHaveLength(2);
      expect((await lstat(directory)).mode & 0o777).toBe(0o700);
      const log = active.files[0]!;
      expect((await lstat(log)).mode & 0o777).toBe(0o600);
      const alias = path.join(home, "alias");
      await symlink(directory, alias);
      const config = await resolveConfig({ cwd: home, home, env: {} });
      const previous = process.env.XDG_STATE_HOME;
      process.env.XDG_STATE_HOME = path.join(home, ".local/state");
      try {
        for (const target of [directory, alias]) {
          await expect(
            withResolvedConfig(config, () =>
              resolveWorkspacePath(path.join(target, path.basename(log))),
            ),
          ).rejects.toMatchObject({ code: "path_denied" });
          await expect(
            new WorkspaceRegistry().open({ directory: target } as Parameters<
              WorkspaceRegistry["open"]
            >[0]),
          ).rejects.toMatchObject({ code: "workspace_mismatch" });
        }
        expect(managedStorageFilter(home)(log)).toBe(true);
        const linked = path.join(home, "alternate.ts");
        await link(log, linked);
        try {
          expect(managedStorageFilter(home)(linked)).toBe(true);
          expect(
            managedStorageFilter(home)(path.join(alias, path.basename(log))),
          ).toBe(true);
          await expect(
            withResolvedConfig(config, () => resolveWorkspacePath(linked)),
          ).rejects.toMatchObject({ code: "path_denied" });
        } finally {
          await rm(linked);
        }
      } finally {
        if (previous === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = previous;
      }
    } finally {
      await Promise.all([one.close(), two.close()]);
    }
    expect((await inspectDebugLog(options())).enabled).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "refuses symlinked and permissive destinations without fallback",
  async () => {
    expect(
      (
        await openDebugLog({
          enabled: true,
          home,
          env: { XDG_STATE_HOME: "relative" },
        })
      ).enabled,
    ).toBe(false);
    const project = path.join(home, "project");
    await mkdir(path.join(project, ".git"), { recursive: true });
    expect(
      (
        await openDebugLog({
          enabled: true,
          home,
          env: { XDG_STATE_HOME: project },
        })
      ).enabled,
    ).toBe(false);
    expect(await readdir(project)).toEqual([".git"]);
    const other = path.join(home, "unrelated");
    await mkdir(other);
    await mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
    await symlink(other, directory);
    expect((await openDebugLog(options())).enabled).toBe(false);
    expect(await readdir(other)).toEqual([]);
    await rm(directory);
    await mkdir(directory);
    await chmod(directory, 0o755);
    expect((await openDebugLog(options())).enabled).toBe(false);
    expect(await readdir(directory)).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "one stalled writer limits admission, retries short writes and accounts for loss",
  async () => {
    const gate = deferred();
    let writes = 0;
    const log = await openDebugLog({
      ...options(),
      pendingBytes: 1024,
      write: async (file, chunk) => {
        writes++;
        await gate.promise;
        return (await file.write(chunk.subarray(0, 33))).bytesWritten;
      },
    });
    for (let i = 0; i < 100; i++) log.write({ event: "startup" });
    expect(log.dropped).toBeGreaterThan(0);
    expect(writes).toBeLessThanOrEqual(1);
    gate.resolve();
    await log.close();
    const lines = (await read())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.at(-1)).toMatchObject({
      event: "shutdown",
      dropped: log.dropped,
    });
    expect(lines.filter((line) => line.event === "loss")).toHaveLength(1);
    const counts = lines.map((row) => row.dropped);
    expect(counts).toEqual([...counts].sort((a, b) => a - b));
    expect(writes).toBeGreaterThan(lines.length);
  },
);

test.skipIf(process.platform === "win32").each(["ENOSPC", "EACCES"])(
  "disk failure %s does not reject close or recurse",
  async (code) => {
    const log = await openDebugLog({
      ...options(),
      write: async () => {
        throw Object.assign(new Error("SECRET_MARKER"), { code });
      },
    });
    log.write({ event: "startup" });
    await log.close();
    expect(log.dropped).toBeGreaterThan(0);
    expect(await read()).not.toContain("SECRET_MARKER");
  },
);

test.skipIf(process.platform === "win32")(
  "rotate, expire and resume without touching unrelated or still active files",
  async () => {
    const log = await openDebugLog({
      ...options(),
      segmentBytes: 650,
      retainedBytes: 1350,
    });
    for (let i = 0; i < 15; i++) log.write({ event: "startup" });
    await log.close();
    const names = await readdir(directory);
    expect(names.length).toBeGreaterThan(1);
    expect(Buffer.byteLength(await read())).toBeLessThanOrEqual(1350);
    const unrelated = path.join(directory, "other.ndjson");
    await writeFile(unrelated, "partial");
    for (const name of names)
      await utimes(
        path.join(directory, name),
        new Date(MOCK_EPOCH - 604800000),
        new Date(MOCK_EPOCH - 604800000),
      );
    const resumed = await openDebugLog(options());
    await resumed.close();
    expect(
      (await readdir(directory)).filter((name) => names.includes(name)),
    ).toEqual([]);
    expect(await readFile(unrelated, "utf8")).toBe("partial");
  },
);

test.skipIf(process.platform === "win32")(
  "diagnostics ignore an incomplete tail and never return record contents",
  async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = path.join(
      directory,
      `ast-mcp-${process.pid}-${crypto.randomUUID()}.active.ndjson`,
    );
    await writeFile(file, '{"dropped":7,"path":"SECRET_MARKER"}\n{"dropped":', {
      mode: 0o600,
    });
    const report = await inspectDebugLog(options());
    expect(report).toMatchObject({ enabled: true, dropped: 7, files: [file] });
    expect(JSON.stringify(report)).not.toContain("SECRET_MARKER");
  },
);

test.skipIf(process.platform === "win32")(
  "active segments have a fixed admission bound and restart frees capacity",
  async () => {
    const logs = [];
    try {
      for (let i = 0; i < 5; i++) logs.push(await openDebugLog(options()));
      const sixth = await openDebugLog(options());
      expect(sixth.enabled).toBe(false);
      expect((await inspectDebugLog(options())).files).toHaveLength(5);
      await logs[0]!.close();
      const resumed = await openDebugLog(options());
      logs.push(resumed);
      expect(resumed.enabled).toBe(true);
    } finally {
      await Promise.all(logs.map((log) => log.close()));
    }
  },
);
