import { beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { withConfig } from "../../src/config";
import { configRegistry } from "../../src/config/registry";
import {
  structuredUpstreamToolResult,
  toolFailure,
} from "../../src/helpers/mcp-schema";
import { readFilesSafely } from "../../src/runtime/file-read";
import {
  configuredExecution,
  localExecution,
} from "../../src/tools/configured";
import registerFileTools from "../../src/tools/files";
import { hermeticConfig } from "../support/hermetic-config";
import { createMockTime } from "../support/mock-time";

beforeEach(() => {
  createMockTime();
});

type RegisteredTool = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}>;

test("upstream tool results preserve structured success and failure", () => {
  const success = structuredUpstreamToolResult(
    { content: [{ text: "ok", type: "text" }] },
    "map",
  );
  expect(success).toMatchObject({ structuredContent: { ok: true } });

  const failure = structuredUpstreamToolResult(
    {
      content: [{ type: "image" }, { text: "upstream failed", type: "text" }],
      isError: true,
    },
    "map",
  );
  expect(failure).toMatchObject({
    isError: true,
    structuredContent: {
      error: {
        code: "upstream_tool_error",
        message: "upstream failed",
        suggestedNextCall: "map",
      },
      ok: false,
    },
  });
  expect(
    structuredUpstreamToolResult(
      { content: [{ type: "text" }], isError: true },
      "show",
    ),
  ).toMatchObject({
    structuredContent: { error: { message: "Upstream tool failed" } },
  });
  expect(
    toolFailure(new Error("Stale file context: expected abc, found def")),
  ).toMatchObject({
    structuredContent: {
      error: {
        code: "stale_or_missing_hash",
        retryable: true,
        suggestedNextCall: "file_hash",
      },
    },
  });
  expect(
    toolFailure(
      new Error(
        "file_patch requires expectedSha256 while safety.require_hash is enabled",
      ),
    ),
  ).toMatchObject({
    structuredContent: { error: { code: "stale_or_missing_hash" } },
  });
});

test("file tool handlers execute keyed batches without transport indirection", async () => {
  const folder = await mkdtemp(path.join(process.cwd(), ".tmp-file-tools-"));
  const registered = new Map<string, RegisteredTool>();
  const definitions = new Map<string, unknown>();
  const server = {
    registerTool(name: string, _definition: unknown, handler: RegisteredTool) {
      registered.set(name, handler);
      definitions.set(name, _definition);
    },
  };

  try {
    registerFileTools(server as never);
    const first = path.join(folder, "first.txt");
    const second = path.join(folder, "second.txt");
    const notes = path.join(folder, "notes.md");
    const writeSchema = (
      definitions.get("file_write") as {
        inputSchema: { safeParse: (value: unknown) => { success: boolean } };
      }
    ).inputSchema;
    const patchSchema = (
      definitions.get("file_patch") as {
        inputSchema: { safeParse: (value: unknown) => { success: boolean } };
      }
    ).inputSchema;
    const readSchema = (
      definitions.get("file_read") as {
        inputSchema: { safeParse: (value: unknown) => { success: boolean } };
      }
    ).inputSchema;
    expect(
      writeSchema.safeParse({ files: { [first]: { content: "x" } } }).success,
    ).toBeTrue();
    expect(
      patchSchema.safeParse({
        files: {
          [notes]: {
            aiderBlocks: [{ replace: "x", search: "alpha" }],
            expectedSha256: "0".repeat(64),
            patchStrategy: "aider_block",
          },
        },
      }).success,
    ).toBeTrue();
    expect(
      readSchema.safeParse({
        files: [{ filePath: notes, range: { end: 2, start: 0 } }],
      }).success,
    ).toBeTrue();
    expect(
      readSchema.safeParse({
        files: [
          { filePath: notes, lines: [0, 2], range: { end: 2, start: 0 } },
        ],
      }).success,
    ).toBeFalse();
    expect(
      readSchema.safeParse({
        files: [
          {
            filePath: notes,
            match: { pattern: "alpha" },
            mode: "ast",
          },
        ],
      }).success,
    ).toBeFalse();
    expect(
      readSchema.safeParse({
        files: [
          {
            filePath: notes,
            match: { pattern: "alpha" },
            mode: "text",
          },
        ],
      }).success,
    ).toBeTrue();
    expect(
      patchSchema.safeParse({
        files: {
          [notes]: { previewReceipt: "8dcdf7de-8954-4a1b-88c4-aa3085741c50" },
        },
      }).success,
    ).toBeTrue();
    expect(
      patchSchema.safeParse({ files: { [notes]: {} } }).success,
    ).toBeFalse();
    expect(
      patchSchema.safeParse({
        files: {
          [notes]: {
            patchStrategy: "aider_block",
            previewReceipt: "8dcdf7de-8954-4a1b-88c4-aa3085741c50",
          },
        },
      }).success,
    ).toBeFalse();
    const diff = {
      patchStrategy: "unified_diff",
      unifiedDiff: "@@ -1 +1 @@\n-a\n+A\n",
    };
    const accepts = (operation: unknown) =>
      patchSchema.safeParse({ files: { [notes]: operation } }).success;
    expect(accepts(diff)).toBeTrue();
    for (const invalid of [
      { unifiedDiff: diff.unifiedDiff },
      { ...diff, unifiedDiff: "" },
      { ...diff, unifiedDiff: " \n " },
      { ...diff, aiderBlocks: [] },
      { ...diff, astRules: [] },
      { ...diff, patchStrategy: "ast" },
      { ...diff, patchStrategy: "aider_block" },
      {
        unifiedDiff: diff.unifiedDiff,
        previewReceipt: "8dcdf7de-8954-4a1b-88c4-aa3085741c50",
      },
    ])
      expect(accepts(invalid)).toBeFalse();
    await writeFile(notes, "alpha\nbeta\n");

    const written = await (registered.get("file_write") as RegisteredTool)({
      files: {
        [first]: { content: "first\n" },
        [second]: { content: "second\n" },
      },
    });
    if (written.isError)
      throw new Error(
        written.content.map((item) => item.text ?? "").join("\n"),
      );
    expect(written.isError).not.toBeTrue();

    const read = await (registered.get("file_read") as RegisteredTool)({
      files: [
        { filePath: first, range: { end: 2, start: 0 } },
        { filePath: second, lines: [0, 2] },
      ],
    });
    expect(read.isError).not.toBeTrue();

    const hashed = await (registered.get("file_hash") as RegisteredTool)({
      filePaths: [first, second],
    });
    const capabilities = await (
      registered.get("file_capabilities") as RegisteredTool
    )({ filePaths: [notes] });
    expect(hashed.isError).not.toBeTrue();
    expect(capabilities.isError).not.toBeTrue();

    const hashFailure = await (registered.get("file_hash") as RegisteredTool)({
      filePaths: ["/etc/hosts"],
    });
    // Single-item all-reject batches surface as a top-level error through
    // localExecution too (parity with configuredExecution).
    expect(hashFailure.isError).toBeTrue();
    const hashFailureBody = JSON.parse(
      hashFailure.content[0]?.text ?? "{}",
    ) as { error?: { message: string }; ok: boolean };
    expect(hashFailureBody.ok).toBeFalse();
    expect(typeof hashFailureBody.error?.message).toBe("string");

    const writeFailure = await (registered.get("file_write") as RegisteredTool)(
      {
        files: {
          [path.join(process.cwd(), "src/server/index.ts")]: { content: "x" },
        },
      },
    );
    expect(writeFailure.isError).toBeTrue();

    const astRead = await (registered.get("file_read") as RegisteredTool)({
      files: [{ filePath: path.join(process.cwd(), "src/server/index.ts") }],
    });
    const textRead = await (registered.get("file_read") as RegisteredTool)({
      files: [
        {
          filePath: path.join(process.cwd(), "src/server/index.ts"),
          mode: "text",
        },
      ],
    });
    expect(astRead.isError).not.toBeTrue();
    expect(textRead.isError).not.toBeTrue();
  } finally {
    await configRegistry.close();
    await rm(folder, { force: true, recursive: true });
  }
});

test("file patch preserves content verbatim by default and batch output", async () => {
  const folder = await mkdtemp(
    path.join(os.tmpdir(), "ast-mcp-file-tools-default-"),
  );
  try {
    await mkdir(path.join(folder, ".git"));
    await writeFile(path.join(folder, "ast-mcp.toml"), "version = 2\n");
    const options = hermeticConfig(folder);
    const notes = path.join(folder, "notes.ts");
    await writeFile(notes, "const alpha=1;\nconst beta=2;\n");
    const registered = new Map<string, RegisteredTool>();
    const server = {
      registerTool(
        name: string,
        _definition: unknown,
        handler: RegisteredTool,
      ) {
        registered.set(name, handler);
      },
    };
    registerFileTools(server as never, async (_args, operation) =>
      withConfig(options, operation),
    );
    const original = await Bun.file(notes).text();
    const expectedSha256 = new Bun.CryptoHasher("sha256")
      .update(original)
      .digest("hex");
    const patch = registered.get("file_patch");
    if (!patch) throw new Error("file_patch handler was not registered");
    const patched = await patch({
      files: {
        [notes]: {
          aiderBlocks: [
            { replace: "one", search: "alpha" },
            { replace: "two", search: "beta" },
          ],
          expectedSha256,
          patchStrategy: "aider_block",
        },
      },
    });
    if (patched.isError)
      throw new Error(
        patched.content.map((item) => item.text ?? "").join("\n"),
      );
    expect(patched.isError).not.toBeTrue();
    expect(await readFile(notes, "utf8")).toBe("const one=1;\nconst two=2;\n");
  } finally {
    await rm(folder, { force: true, recursive: true });
  }
}, 45_000);

test("file patch reuses the sha256 from the preceding file_read and rejects a stale read sha", async () => {
  const folder = await mkdtemp(
    path.join(os.tmpdir(), "ast-mcp-file-tools-read-sha-"),
  );
  try {
    await mkdir(path.join(folder, ".git"));
    await writeFile(path.join(folder, "ast-mcp.toml"), "version = 2\n");
    const options = hermeticConfig(folder);
    const notes = path.join(folder, "notes.ts");
    await writeFile(notes, "const alpha=1;\n");
    const registered = new Map<string, RegisteredTool>();
    const server = {
      registerTool(
        name: string,
        _definition: unknown,
        handler: RegisteredTool,
      ) {
        registered.set(name, handler);
      },
    };
    registerFileTools(server as never, async (_args, operation) =>
      withConfig(options, operation),
    );
    const read = registered.get("file_read");
    const patch = registered.get("file_patch");
    if (!read || !patch)
      throw new Error("file_read and file_patch handlers must be registered");

    const readResult = await read({
      files: [{ filePath: notes, mode: "text" }],
    });
    expect(readResult.isError).not.toBeTrue();
    const readOutcome = (
      JSON.parse(readResult.content[0]?.text ?? "{}") as {
        files: Array<{
          status: string;
          value?: { sha256?: string };
        }>;
      }
    ).files[0];
    expect(readOutcome?.status).toBe("fulfilled");
    const readSha256 = readOutcome?.value?.sha256;
    expect(readSha256).toMatch(/^[0-9a-f]{64}$/);

    const patched = await patch({
      files: {
        [notes]: {
          aiderBlocks: [{ replace: "one", search: "alpha" }],
          expectedSha256: readSha256,
          patchStrategy: "aider_block",
        },
      },
    });
    expect(patched.isError).not.toBeTrue();
    expect(await readFile(notes, "utf8")).toBe("const one=1;\n");

    const stale = await patch({
      files: {
        [notes]: {
          aiderBlocks: [{ replace: "two", search: "one" }],
          expectedSha256: readSha256,
          patchStrategy: "aider_block",
        },
      },
    });
    expect(stale.isError).toBeTrue();
    const staleBody = stale.content.map((item) => item.text ?? "").join("\n");
    expect(staleBody).toMatch(/stale_or_missing_hash|stale file context|hash/i);
    expect(await readFile(notes, "utf8")).toBe("const one=1;\n");
  } finally {
    await rm(folder, { force: true, recursive: true });
  }
}, 45_000);

test("all-rejected file_read retains retryable and remaining errors", async () => {
  const folder = await mkdtemp(path.join(process.cwd(), ".tmp-file-tools-"));
  const registered = new Map<string, RegisteredTool>();
  const server = {
    registerTool(name: string, _definition: unknown, handler: RegisteredTool) {
      registered.set(name, handler);
    },
  };
  try {
    registerFileTools(server as never);
    const first = path.join(folder, "first.txt");
    const second = path.join(folder, "second.txt");
    await Promise.all([
      writeFile(first, "alpha\n"),
      writeFile(second, "beta\n"),
    ]);
    const invalid = await (registered.get("file_read") as RegisteredTool)({
      files: [
        { filePath: first, lines: [0, 1001] },
        { filePath: second, lines: [3, 2] },
      ],
    });
    expect(JSON.parse(invalid.content[0]?.text ?? "{}")).toMatchObject({
      ok: false,
      error: {
        code: "execution_failed",
        suggestedNextCall: "file_read",
        details: {
          stage: "read",
          reason: "line_limit",
          maxLines: 1000,
          errors: [
            { details: { stage: "read", reason: "line_range_invalid" } },
          ],
        },
      },
    });
    const failed = await (registered.get("file_read") as RegisteredTool)({
      files: [
        { filePath: first, mode: "ast" },
        { filePath: second, mode: "ast" },
      ],
    });
    expect(failed.isError).toBeTrue();
    const body = JSON.parse(failed.content[0]?.text ?? "{}") as {
      error: {
        code: string;
        details: {
          capabilities: { kind: string };
          errors: Array<{ code: string; retryable: boolean }>;
        };
        retryable: boolean;
      };
      ok: boolean;
    };
    expect(body.ok).toBeFalse();
    expect(body.error).toMatchObject({
      code: "read_mode_unavailable",
      retryable: true,
      suggestedNextCall: "file_capabilities",
    });
    expect(body.error.details.capabilities.kind).toBe("text");
    expect(body.error.details.errors).toHaveLength(1);
    expect(body.error.details.errors[0]).toMatchObject({
      code: "read_mode_unavailable",
      retryable: true,
    });
  } finally {
    await configRegistry.close();
    await rm(folder, { force: true, recursive: true });
  }
});

test("single missing file errors at top level through local and configured execution", async () => {
  const folder = await mkdtemp(path.join(process.cwd(), ".tmp-file-tools-"));
  try {
    const missing = path.join(folder, "missing.txt");
    const requests = [{ filePath: missing, mode: "text" as const }];
    const operation = (signal?: AbortSignal) =>
      readFilesSafely(requests, { signal });
    const mockServer = {
      server: {
        getClientCapabilities: () => ({}),
        setNotificationHandler: () => {},
      },
    };
    for (const execute of [
      localExecution,
      configuredExecution(mockServer as never),
    ]) {
      await expect(
        execute({}, operation, undefined, "file_read"),
      ).rejects.toThrowError(/missing\.txt/);
    }
  } finally {
    await configRegistry.close();
    await rm(folder, { force: true, recursive: true });
  }
});

test("workspace file results echo workspaceId and round-trip its relative paths", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-file-tools-id-"));
  try {
    await mkdir(path.join(root, ".git"));
    await writeFile(
      path.join(root, "ast-mcp.toml"),
      [
        "version = 2",
        "[[paths]]",
        'id = "workspace"',
        'path = "."',
        'policies = { read = "allow", write = "allow", delete = "allow" }',
        "",
      ].join("\n"),
    );
    const notes = path.join(root, "notes.txt");
    await writeFile(notes, "alpha\n");
    const handlers = new Map<string, RegisteredTool>();
    const server = {
      server: {
        getClientCapabilities: () => ({ roots: {} }),
        listRoots: async () => ({
          roots: [{ name: path.basename(root), uri: pathToFileURL(root).href }],
        }),
        setNotificationHandler: () => {},
      },
      registerTool(
        name: string,
        _definition: unknown,
        handler: RegisteredTool,
      ) {
        handlers.set(name, handler);
      },
    };
    const execute = configuredExecution(server as never);
    registerFileTools(server as never, execute);
    const workspace = await execute.openWorkspace!({ directory: root });
    const workspaceId = workspace.selectionWorkspaceId ?? workspace.workspaceId;
    type Data = {
      files: Array<{
        status: string;
        value?: { filePath: string; sha256: string };
      }>;
      workspaceId?: string;
    };
    const call = (
      name: string,
      args: Record<string, unknown>,
    ): Promise<unknown> =>
      (
        handlers.get(name)! as unknown as (
          input: Record<string, unknown>,
          context: unknown,
        ) => Promise<unknown>
      )(args, {});
    const readResult = (await call("file_read", {
      files: [{ filePath: "notes.txt", mode: "text" }],
      workspaceId,
    })) as unknown as { isError?: boolean; structuredContent: { data: Data } };
    expect(readResult.isError, JSON.stringify(readResult)).not.toBeTrue();
    const readData = readResult.structuredContent.data;
    expect(readData.workspaceId).toBe(workspaceId);
    expect(readData.files[0]).toMatchObject({
      status: "fulfilled",
      value: { filePath: "notes.txt" },
    });
    const echoedPath = readData.files[0]!.value!.filePath;
    const hashed = (await call("file_hash", {
      filePaths: [echoedPath],
      workspaceId: readData.workspaceId,
    })) as unknown as { isError?: boolean; structuredContent: { data: Data } };
    expect(hashed.isError, JSON.stringify(hashed)).not.toBeTrue();
    expect(hashed.structuredContent.data.workspaceId).toBe(workspaceId);
    expect(hashed.structuredContent.data.files[0]).toMatchObject({
      status: "fulfilled",
      value: {
        filePath: "notes.txt",
        sha256: new Bun.CryptoHasher("sha256").update("alpha\n").digest("hex"),
      },
    });
    const capabilities = (await call("file_capabilities", {
      filePaths: [echoedPath],
      workspaceId: readData.workspaceId,
    })) as unknown as { isError?: boolean; structuredContent: { data: Data } };
    expect(capabilities.isError, JSON.stringify(capabilities)).not.toBeTrue();
    expect(capabilities.structuredContent.data.workspaceId).toBe(workspaceId);
    type WorkspaceIdData = { workspaceId?: string };
    const written = (await call("file_write", {
      files: { "written.txt": { content: "gamma\n" } },
      workspaceId,
    })) as unknown as {
      isError?: boolean;
      structuredContent: { data: WorkspaceIdData };
    };
    expect(written.isError, JSON.stringify(written)).not.toBeTrue();
    expect(written.structuredContent.data.workspaceId).toBe(workspaceId);
    const patched = (await call("file_patch", {
      files: {
        "notes.txt": {
          aiderBlocks: [{ replace: "omega", search: "alpha" }],
          expectedSha256: new Bun.CryptoHasher("sha256")
            .update("alpha\n")
            .digest("hex"),
          patchStrategy: "aider_block",
        },
      },
      workspaceId,
    })) as unknown as {
      isError?: boolean;
      structuredContent: { data: WorkspaceIdData };
    };
    expect(patched.isError, JSON.stringify(patched)).not.toBeTrue();
    expect(patched.structuredContent.data.workspaceId).toBe(workspaceId);
    expect(await readFile(notes, "utf8")).toBe("omega\n");
  } finally {
    await configRegistry.close();
    await rm(root, { force: true, recursive: true });
  }
}, 45_000);
