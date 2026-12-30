import { expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  accountLookupCommand,
  privateLockDatabasePath,
  privateLockDatabasePathSync,
  ensurePrivateLockDirectory,
  readSystemAccount,
  systemAccount,
} from "../../src/runtime/private-lock-directory.ts";
import { createMockTime } from "../support/mock-time";

test("account lookup uses the current runtime and clears native home overrides inside its child", () => {
  const { argv: command, input } = accountLookupCommand();
  expect(command[0]).toBe(process.execPath);
  expect(command.slice(1, 3)).toEqual(["--no-env-file", "-"]);
  expect(input).toContain("delete process.env[key]");
  expect(input).toContain("USERPROFILE");
  expect(input).toContain("os.userInfo()");
  expect(command.join(" ")).not.toContain("powershell");
});

test.skipIf(process.platform !== "win32")(
  "Windows native lookup ignores home overrides restored by process creation",
  async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "ast-mcp-account-native-"),
    );
    const original = Bun.spawn;
    const baseline = await readSystemAccount();
    const { argv: command } = accountLookupCommand();
    const spawned: ReturnType<typeof Bun.spawn>[] = [];
    const spawn = spyOn(Bun, "spawn").mockImplementation(((_args, options) => {
      const child = original(command, {
        ...options,
        env: {
          ...options?.env,
          HOME: root,
          USERPROFILE: root,
          HOMEDRIVE: path.parse(root).root,
          HOMEPATH: root,
        },
      });
      spawned.push(child);
      return child;
    }) as typeof Bun.spawn);
    try {
      const first = await readSystemAccount();
      expect(first).toEqual(baseline);
      expect(first.homedir.toLowerCase()).not.toBe(root.toLowerCase());
      expect(await readSystemAccount()).toEqual(baseline);
    } finally {
      spawn.mockRestore();
      for (const child of spawned) {
        child.kill();
        await child.exited;
      }
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000,
);

test("account lookup removes environment home and runtime options with mixed casing", async () => {
  const names = [
    "hOmE",
    "UserProfile",
    "HomeDrive",
    "HomePath",
    "Node_Options",
    "Bun_Options",
  ];
  const ambientCliMode = process.env.BUN_BE_BUN;
  const before = names.map((name) => process.env[name]);
  const original = Bun.spawn;
  let environment: NodeJS.ProcessEnv | undefined;
  const spawn = spyOn(Bun, "spawn").mockImplementation(((_command, options) => {
    environment = options?.env;
    return original(
      [
        process.execPath,
        "--eval",
        'console.log(JSON.stringify({homedir: process.cwd(),uid: process.platform === "win32" ? -1 : process.geteuid()}))',
      ],
      { env: options?.env, stdout: "pipe", stderr: "ignore" },
    );
  }) as typeof Bun.spawn);
  try {
    for (const name of names) process.env[name] = "untrusted";
    process.env.BUN_BE_BUN = "0";
    await readSystemAccount();
    expect(environment?.BUN_BE_BUN).toBe("1");
    expect(process.env.BUN_BE_BUN).toBe("0");
    for (const name of names) {
      expect(
        Object.keys(environment!).some(
          (key) => key.toUpperCase() === name.toUpperCase(),
        ),
      ).toBe(false);
      expect(process.env[name]).toBe("untrusted");
    }
  } finally {
    spawn.mockRestore();
    if (ambientCliMode === undefined) delete process.env.BUN_BE_BUN;
    else process.env.BUN_BE_BUN = ambientCliMode;
    for (const [index, name] of names.entries()) {
      if (before[index] === undefined) delete process.env[name];
      else process.env[name] = before[index];
    }
  }
});

test("account output accepts 4096 bytes and stops once on overflow", async () => {
  createMockTime();
  const account = { homedir: process.cwd(), uid: process.geteuid?.() ?? -1 };
  const json = JSON.stringify(account);
  let stops = 0;
  const child = (size: number) => ({
    stdout: new Response(json + " ".repeat(size - Buffer.byteLength(json)))
      .body!,
    exited: Promise.resolve(0),
    kill() {
      stops++;
    },
  });
  const spawn = spyOn(Bun, "spawn")
    .mockReturnValueOnce(child(4096) as never)
    .mockReturnValueOnce(child(4097) as never);
  try {
    expect(await readSystemAccount()).toEqual(account);
    await expect(readSystemAccount()).rejects.toMatchObject({
      code: "mutation_lock_account_unavailable",
    });
    expect(stops).toBe(1);
  } finally {
    spawn.mockRestore();
  }
});

test("account deadline also bounds child exit after output EOF", async () => {
  const time = createMockTime();
  const exited = Promise.withResolvers<number>();
  const stdout = new Blob().stream();
  let kills = 0;
  const spawn = spyOn(Bun, "spawn").mockReturnValue({
    stdout,
    exited: exited.promise,
    kill() {
      kills++;
    },
  } as never);
  const outcome = readSystemAccount().catch((error: unknown) => error);
  try {
    await time.advanceBy(4999);
    expect(stdout.locked).toBeFalse();
    expect(kills).toBe(0);
    await time.advanceBy(1);
    expect(
      await Promise.race([outcome, Promise.resolve("pending")]),
    ).toMatchObject({
      code: "mutation_lock_account_unavailable",
    });
    expect(kills).toBe(1);
    expect(time.pending()).toBe(0);
  } finally {
    exited.resolve(1);
    await outcome;
    spawn.mockRestore();
  }
});

test("account lookup deadlines terminate a nonresponsive child", async () => {
  const time = createMockTime();
  const exited = Promise.withResolvers<number>();
  let output!: ReadableStreamDefaultController<Uint8Array>;
  let killed = false;
  const child = {
    stdout: new ReadableStream<Uint8Array>({
      start(controller) {
        output = controller;
      },
    }),
    exited: exited.promise,
    kill() {
      if (killed) return;
      killed = true;
      output.close();
      exited.resolve(1);
    },
  };
  const spawn = spyOn(Bun, "spawn").mockReturnValue(child as never);
  const lookup = readSystemAccount().then(
    () => {
      throw new Error("Stalled account lookup unexpectedly succeeded");
    },
    (error) => error,
  );
  try {
    expect(killed).toBeFalse();
    await time.advanceBy(5000);
    expect(await lookup).toMatchObject({
      code: "mutation_lock_account_unavailable",
    });
    expect(killed).toBeTrue();
  } finally {
    child.kill();
    await lookup;
    spawn.mockRestore();
  }
});

test("cached account resolution retries after a transient lookup failure", async () => {
  const isolated = await import(
    Bun.fileURLToPath(
      new URL("../../src/runtime/private-lock-directory.ts", import.meta.url),
    ) + "?cache-failure"
  );
  let calls = 0;
  const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
    calls++;
    throw new Error("account lookup denied");
  });
  try {
    await expect(isolated.systemAccount()).rejects.toMatchObject({
      code: "mutation_lock_account_unavailable",
    });
    await expect(isolated.systemAccount()).rejects.toMatchObject({
      code: "mutation_lock_account_unavailable",
    });
    expect(calls).toBe(2);
    await systemAccount().catch(() => undefined);
  } finally {
    spawn.mockRestore();
  }
  expect(path.isAbsolute((await isolated.systemAccount()).homedir)).toBe(true);
});

test.each([
  ["malformed JSON", 'console.log("invalid")'],
  [
    "invalid account identity",
    'console.log(JSON.stringify({ homedir: "relative", uid: -1 }))',
  ],
  ["excessive output", 'console.log("x".repeat(5000))'],
  ["failed child", "process.exit(3)"],
] as const)("account lookup fails closed for %s", async (_name, code) => {
  const original = Bun.spawn;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
    child = original([process.execPath, "--eval", code], {
      stdout: "pipe",
      stderr: "ignore",
    });
    return child;
  });
  try {
    await expect(readSystemAccount()).rejects.toMatchObject({
      code: "mutation_lock_account_unavailable",
    });
    expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true);
  } finally {
    spawn.mockRestore();
    child?.kill();
    if (child) await child.exited;
  }
});

test("synchronous first-use lookup resolves the account and rejects lookup failures", async () => {
  const modulePath = Bun.fileURLToPath(
    new URL("../../src/runtime/private-lock-directory.ts", import.meta.url),
  );
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-first-account-"));
  let database: string | undefined;
  try {
    const fresh = await import(modulePath + "?sync-first-success");
    database = fresh.privateLockDatabasePathSync(path.join(root, "target"));
    expect(await fresh.privateLockDatabasePath(path.join(root, "target"))).toBe(
      database,
    );
    const failing = await import(modulePath + "?sync-first-failure");
    const spawn = spyOn(childProcess, "spawnSync").mockImplementation(() => {
      throw new Error("account lookup denied");
    });
    try {
      expect(() =>
        failing.privateLockDatabasePathSync(path.join(root, "failed")),
      ).toThrow("Cannot resolve the operating-system account");
    } finally {
      spawn.mockRestore();
    }
  } finally {
    if (database) await rm(database, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("relative account homes are rejected before filesystem access", async () => {
  await expect(
    ensurePrivateLockDirectory({ homedir: "relative", uid: os.userInfo().uid }),
  ).rejects.toMatchObject({ code: "mutation_lock_directory_unsafe" });
});

test("sync and async lock identities share a database and refuse symlinks", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-private-db-"));
  const identity = path.join(root, "target");
  const database = await privateLockDatabasePath(identity);
  try {
    expect(privateLockDatabasePathSync(identity)).toBe(database);
    await rm(database);
    await symlink(path.join(root, "victim"), database);
    await expect(privateLockDatabasePath(identity)).rejects.toMatchObject({
      code: "mutation_lock_directory_unsafe",
    });
    expect(() => privateLockDatabasePathSync(identity)).toThrow(
      "account-owned regular file",
    );
  } finally {
    await rm(database, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("synchronous account lookup ignores a changed home and temporary directory", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-sync-account-"));
  const identity = path.join(root, "target");
  const expected = await privateLockDatabasePath(identity);
  const modulePath = Bun.fileURLToPath(
    new URL("../../src/runtime/private-lock-directory.ts", import.meta.url),
  );
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `import { privateLockDatabasePathSync } from ${JSON.stringify(modulePath)}; console.log(privateLockDatabasePathSync(${JSON.stringify(identity)}));`,
      ],
      {
        env: {
          ...process.env,
          HOME: root,
          USERPROFILE: root,
          TMPDIR: root,
          TMP: root,
          TEMP: root,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, output, errors] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(0);
    expect(errors).toBe("");
    expect(output.trim()).toBe(expected);
  } finally {
    await rm(expected, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});
