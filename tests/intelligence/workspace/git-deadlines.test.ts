import { beforeEach, expect, spyOn, test } from "bun:test";

import {
  createMockTime,
  deferred,
  flushMicrotasks,
} from "../../support/mock-time.ts";
beforeEach(() => {
  createMockTime();
});
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  discoverGitWorkspace,
  gitDirtyOverlayId,
  gitWorkingState,
  resolveRevision,
  runGitRaw,
  withWorkspaceGitContext,
} from "../../../src/intelligence/workspace/git.ts";

test("an expired Git context rejects before spawning a process", async () => {
  const spawn = spyOn(Bun, "spawn");
  try {
    await expect(
      withWorkspaceGitContext({ timeoutMs: 0 }, () =>
        runGitRaw(process.cwd(), ["status"]),
      ),
    ).rejects.toMatchObject({ code: "workspace_git_failure" });
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    spawn.mockRestore();
  }
});

for (const mode of ["abort", "overflow"] as const)
  test.skipIf(process.platform === "win32")(
    `POSIX Git ${mode} reaps descendants after its process leader exits`,
    async () => {
      const reading = deferred();
      const controller = new AbortController();
      const reason = new Error("Git caller cancelled");
      let stdout!: ReadableStreamDefaultController<Uint8Array>;
      let stderr!: ReadableStreamDefaultController<Uint8Array>;
      const child = {
        exitCode: 0,
        exited: Promise.resolve(0),
        pid: 12345,
        kill() {},
        stdout: new ReadableStream<Uint8Array>({
          start(output) {
            stdout = output;
          },
          pull() {
            reading.resolve();
          },
        }),
        stderr: new ReadableStream<Uint8Array>({
          start(output) {
            stderr = output;
          },
        }),
      };
      const close = () => {
        stdout.close();
        stderr.close();
      };
      const spawn = spyOn(Bun, "spawn")
        .mockReturnValueOnce(child as never)
        .mockImplementation(() => {
          close();
          return { exitCode: 0, exited: Promise.resolve(0) } as never;
        });
      const kill = spyOn(process, "kill").mockImplementation(() => {
        close();
        return true;
      });
      try {
        const pending = runGitRaw(
          process.cwd(),
          ["status"],
          controller.signal,
          undefined,
          1,
        );
        void pending.catch(() => {});
        await reading.promise;
        if (mode === "abort") {
          controller.abort(reason);
          await expect(pending).rejects.toBe(reason);
        } else {
          stdout.enqueue(new Uint8Array(2));
          await expect(pending).rejects.toMatchObject({
            code: "git_output_limit_exceeded",
          });
        }
        expect(kill).toHaveBeenCalledWith(-12345, "SIGKILL");
      } finally {
        kill.mockRestore();
        spawn.mockRestore();
      }
    },
  );

function gitProbeResult(
  exitCode: number | Promise<number>,
  stdout: string,
  stderr = "",
) {
  return {
    exited: Promise.resolve(exitCode),
    stdout: new Response(stdout).body!,
    stderr: new Response(stderr).body!,
  } as never;
}

test.each([
  { exitCode: 1, stderr: "", code: "workspace_revision_invalid" },
  {
    exitCode: 1,
    stderr: "error: cannot read object",
    code: "workspace_git_failure",
  },
  {
    exitCode: 128,
    stderr: "fatal: Git revision lookup failed",
    code: "workspace_git_failure",
  },
])(
  "Git revision lookup reports $code for exit $exitCode and stderr '$stderr'",
  async ({ exitCode, stderr, code }) => {
    const root = process.cwd();
    const gitDirectory = path.join(root, ".git");
    const oid = "a".repeat(40);
    const spawn = spyOn(Bun, "spawn").mockReturnValueOnce(
      gitProbeResult(exitCode, "", stderr),
    );
    try {
      await expect(
        resolveRevision(
          {
            branch: "main",
            checkoutRoot: root,
            commonGitDirectory: gitDirectory,
            gitDirectory,
            headOid: null,
            isGit: true,
            isLinkedWorktree: false,
            repositoryRoot: root,
          },
          "repository:v1:" + "a".repeat(64),
          { kind: "commit", oid },
        ),
      ).rejects.toMatchObject({ code });
      expect(spawn).toHaveBeenCalledWith(
        [
          "git",
          "-C",
          root,
          "rev-parse",
          "--verify",
          "--quiet",
          oid + "^{commit}",
        ],
        expect.anything(),
      );
    } finally {
      spawn.mockRestore();
    }
  },
);

test("workspace discovery accepts a complete CRLF Git identity", async () => {
  const root = await realpath(process.cwd());
  const gitDirectory = path.join(root, ".fixture-git");
  const headOid = "a".repeat(40);
  const spawn = spyOn(Bun, "spawn")
    .mockReturnValueOnce(
      gitProbeResult(
        0,
        ["true", root, gitDirectory, gitDirectory, ""].join("\r\n"),
      ),
    )
    .mockReturnValueOnce(gitProbeResult(0, headOid + "\r\n"))
    .mockReturnValueOnce(gitProbeResult(0, "fixture-branch\r\n"));
  try {
    expect(await discoverGitWorkspace(root)).toEqual({
      branch: "fixture-branch",
      checkoutRoot: root,
      commonGitDirectory: gitDirectory,
      gitDirectory,
      headOid,
      isGit: true,
      isLinkedWorktree: false,
      repositoryRoot: root,
    });
    expect(spawn).toHaveBeenCalledTimes(3);
  } finally {
    spawn.mockRestore();
  }
});

test("workspace discovery drains both probes before reporting the HEAD error", async () => {
  const root = await realpath(process.cwd());
  const gitDirectory = path.join(root, ".fixture-git");
  const head = deferred<number>();
  const branch = deferred<number>();
  const headStarted = deferred();
  const reason = new Error("HEAD query failed");
  const spawn = spyOn(Bun, "spawn")
    .mockReturnValueOnce(
      gitProbeResult(
        0,
        ["true", root, gitDirectory, gitDirectory, ""].join("\n"),
      ),
    )
    .mockImplementationOnce(() => {
      headStarted.resolve();
      return gitProbeResult(head.promise, "");
    })
    .mockReturnValueOnce(gitProbeResult(branch.promise, ""));
  const discovery = discoverGitWorkspace(root);
  const settled = discovery.then(
    () => ({ error: undefined }),
    (error: unknown) => ({ error }),
  );
  try {
    await headStarted.promise;
    expect(spawn).toHaveBeenCalledTimes(3);
    const branchError = new Error("Branch query failed");
    branch.reject(branchError);
    await flushMicrotasks();
    expect(await Promise.race([settled, Promise.resolve("pending")])).toBe(
      "pending",
    );
    head.reject(reason);
    expect((await settled).error).toBe(reason);
  } finally {
    head.resolve(0);
    branch.resolve(0);
    await settled;
    spawn.mockRestore();
  }
});

test("historical revalidation can discover checkout identity without reading HEAD", async () => {
  const root = await realpath(process.cwd());
  const gitDirectory = path.join(root, ".fixture-git");
  const spawn = spyOn(Bun, "spawn").mockReturnValueOnce(
    gitProbeResult(
      0,
      ["true", root, gitDirectory, gitDirectory, ""].join("\n"),
    ),
  );
  try {
    expect(await discoverGitWorkspace(root, { readHead: false })).toEqual({
      branch: null,
      checkoutRoot: root,
      commonGitDirectory: gitDirectory,
      gitDirectory,
      headOid: null,
      isGit: true,
      isLinkedWorktree: false,
      repositoryRoot: root,
    });
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    spawn.mockRestore();
  }
});

test.each([
  {
    stdout: "",
    stderr:
      "fatal: not a git repository (or any of the parent directories): .git",
  },
  {
    stdout: "",
    stderr:
      "fatal: not a git repository (or any parent up to mount point /checkout)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).",
  },
  {
    stdout: "false\n",
    stderr: "fatal: this operation must be run in a work tree",
  },
])(
  "workspace discovery accepts Git's non-worktree diagnostic $stderr",
  async ({ stdout, stderr }) => {
    const root = await realpath(process.cwd());
    const spawn = spyOn(Bun, "spawn").mockReturnValueOnce(
      gitProbeResult(128, stdout, stderr),
    );
    try {
      expect(await discoverGitWorkspace(root)).toEqual({
        branch: null,
        checkoutRoot: root,
        commonGitDirectory: null,
        gitDirectory: null,
        headOid: null,
        isGit: false,
        isLinkedWorktree: false,
        repositoryRoot: root,
      });
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      spawn.mockRestore();
    }
  },
);

test.each([
  {
    exitCode: 128,
    stdout: "",
    stderr: "fatal: detected dubious ownership in repository at '/checkout'",
    message: "fatal: detected dubious ownership in repository at '/checkout'",
    details: { exitCode: 128 },
  },
  {
    exitCode: 128,
    stdout: "",
    stderr: "fatal: not a git repository: /checkout/broken-gitdir",
    message: "fatal: not a git repository: /checkout/broken-gitdir",
    details: { exitCode: 128 },
  },
  {
    exitCode: 128,
    stdout: "true\n",
    stderr: "fatal: cannot resolve working tree",
    message: "fatal: cannot resolve working tree",
    details: { exitCode: 128 },
  },
  {
    exitCode: 128,
    stdout: "true\n",
    stderr: "",
    message: "Git failed with exit code 128",
    details: { exitCode: 128 },
  },
  {
    exitCode: 0,
    stdout: "true\n/checkout\n/checkout/.git\n",
    stderr: "",
    message: "Git returned incomplete workspace identity",
    details: { values: ["/checkout", "/checkout/.git"] },
  },
])(
  "workspace discovery fails closed when a Git worktree probe returns $message",
  async ({ exitCode, stdout, stderr, message, details }) => {
    const spawn = spyOn(Bun, "spawn").mockReturnValueOnce(
      gitProbeResult(exitCode, stdout, stderr),
    );
    try {
      await expect(discoverGitWorkspace(process.cwd())).rejects.toMatchObject({
        code: "workspace_git_failure",
        message,
        details,
      });
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      spawn.mockRestore();
    }
  },
);

test.each([
  {
    headCode: 128,
    headError: "fatal: cannot read HEAD",
    branchCode: 0,
    branchError: "",
    field: "headOid",
  },
  {
    headCode: 0,
    headError: "",
    branchCode: 1,
    branchError: "error: cannot read branch",
    field: "branch",
  },
])(
  "workspace discovery propagates Git errors when reading $field",
  async ({ headCode, headError, branchCode, branchError, field }) => {
    const root = await realpath(process.cwd());
    const gitDirectory = path.join(root, ".fixture-git");
    const spawn = spyOn(Bun, "spawn")
      .mockReturnValueOnce(
        gitProbeResult(
          0,
          ["true", root, gitDirectory, gitDirectory].join("\n"),
        ),
      )
      .mockReturnValueOnce(gitProbeResult(headCode, "", headError))
      .mockReturnValueOnce(gitProbeResult(branchCode, "", branchError));
    try {
      await expect(discoverGitWorkspace(root)).rejects.toMatchObject({
        code: "workspace_git_failure",
        message: headError || branchError,
        details: { field },
      });
    } finally {
      spawn.mockRestore();
    }
  },
);

test("persistent guard databases do not change workspace state or overlays", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-guard-state-"));
  try {
    expect((await runGitRaw(root, ["init"])).code).toBe(0);
    const git = await discoverGitWorkspace(root);
    for (const name of [
      ".value.ts.ast-mcp.lock",
      ".value.ts.ast-mcp.lock.pending-00000000-0000-4000-8000-000000000000",
      ".value.ts.ast-mcp.lock.stale-00000000-0000-4000-8000-000000000000",
      ".value.ts.ast-mcp.lock.sqlite",
      ".value.ts.ast-mcp.lock.sqlite-journal",
      ".ast-mcp-checkout.lock.sqlite",
      ".ast-mcp-storage-writer.sqlite-wal",
      ".ast-mcp-export.lock.sqlite-shm",
    ])
      await writeFile(path.join(root, name), "internal");
    expect(await gitWorkingState(git)).toMatchObject({
      dirty: false,
      untracked: false,
    });
    expect(
      await gitDirtyOverlayId(
        git,
        "repository:v1:" + "a".repeat(64),
        "revision:v1:" + "b".repeat(64),
      ),
    ).toBeNull();
    await writeFile(
      path.join(root, ".ast-mcp.locknotes.ts"),
      "export const userFile = true;",
    );
    expect(await gitWorkingState(git)).toMatchObject({
      dirty: true,
      untracked: true,
    });
    expect(
      await gitDirtyOverlayId(
        git,
        "repository:v1:" + "a".repeat(64),
        "revision:v1:" + "b".repeat(64),
      ),
    ).not.toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
