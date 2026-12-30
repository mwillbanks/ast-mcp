import { beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { withConfig } from "../../src/config";
import { configRegistry } from "../../src/config/registry";
import { readFileSafely } from "../../src/runtime/file-read";
import { sha256 } from "../../src/runtime/hash";
import registerConfigurationTools from "../../src/tools/configuration";
import { createMockTime } from "../support/mock-time";

beforeEach(() => {
  createMockTime();
});

type ToolResult = {
  content: Array<{ text?: string; type: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};
type ToolHandler = (
  args: Record<string, unknown>,
  context?: unknown,
) => Promise<ToolResult>;

test("config_core accepts three strategies but still limits read modes", () => {
  let schema!: { safeParse(input: unknown): { success: boolean } };
  registerConfigurationTools({
    registerTool(name: string, definition: { inputSchema: typeof schema }) {
      if (name === "config_core") schema = definition.inputSchema;
    },
  } as never);
  const patch = { strategies: ["ast", "aider_block", "unified_diff"] };
  expect(schema.safeParse({ files: { patch } }).success).toBeTrue();
  expect(
    schema.safeParse({
      files: { patch, read: { modes: ["ast", "text", "ast"] } },
    }).success,
  ).toBeFalse();
});

test("configuration tools expose health, policy, and bounded document selectors", async () => {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "ast-mcp-config-tools-v2-"),
  );
  const previousRoots = process.env.AST_MCP_ROOTS;
  const previousXdg = process.env.XDG_CONFIG_HOME;
  const previousAppData = process.env.APPDATA;
  process.env.AST_MCP_ROOTS = root;
  process.env.XDG_CONFIG_HOME = path.join(root, "xdg");
  process.env.APPDATA = path.join(root, "xdg");
  const registered = new Map<string, ToolHandler>();
  const server = {
    registerTool(name: string, _definition: unknown, handler: ToolHandler) {
      registered.set(name, handler);
    },
    server: {
      getClientCapabilities: () => ({ roots: {} }),
      listRoots: async () => ({ roots: [{ uri: `file://${root}` }] }),
    },
  };
  const execute = async <T>(
    _args: unknown,
    operation: () => Promise<T>,
  ): Promise<T> =>
    withConfig(
      {
        cwd: root,
        env: {
          APPDATA: path.join(root, "xdg"),
          AST_MCP_ROOTS: root,
          XDG_CONFIG_HOME: path.join(root, "xdg"),
        },
      },
      operation,
    );

  try {
    await mkdir(path.join(root, ".git"));
    await writeFile(
      path.join(root, "ast-mcp.toml"),
      [
        "version = 2",
        "[[paths]]",
        'id = "workspace"',
        'path = "."',
        'policies = { read = "allow", write = "request" }',
        "",
      ].join("\n"),
    );
    registerConfigurationTools(server as never, execute as never);
    expect(registered.has("config_core")).toBeTrue();
    expect(registered.has("config_paths")).toBeTrue();
    const emptyCore = await (registered.get("config_core") as ToolHandler)({});
    expect(emptyCore.isError).toBeTrue();
    const missingPath = await (registered.get("config_paths") as ToolHandler)({
      operations: [{ id: "missing", op: "remove" }],
    });
    expect(missingPath.isError).toBeTrue();

    const status = await (registered.get("config_status") as ToolHandler)({});
    expect(status.isError).not.toBeTrue();
    const generation = (
      status.structuredContent?.data as { generation: number }
    ).generation;
    expect(Number.isSafeInteger(generation)).toBeTrue();
    expect(generation).toBeGreaterThan(0);
    expect(status.structuredContent).toMatchObject({
      data: {
        diagnostics: [
          {
            code: "deprecated_root_environment",
            source: "AST_MCP_ROOTS",
          },
        ],
        healthy: true,
        version: 2,
      },
      ok: true,
    });

    const policy = await (registered.get("policy_check") as ToolHandler)({
      checks: [
        { operation: "read", path: path.join(root, "data.json") },
        { operation: "write", path: path.join(root, "data.json") },
        { operation: "delete", path: path.join(root, "data.json") },
      ],
    });
    expect(policy.isError).not.toBeTrue();
    if (process.platform !== "win32") {
      const target = path.join(root, "target.json");
      const link = path.join(root, "link.json");
      await writeFile(target, '{"value":1}');
      await symlink(target, link);
      const linkPolicy = await (registered.get("policy_check") as ToolHandler)({
        checks: [{ operation: "read", path: link }],
      });
      expect(linkPolicy.structuredContent).toMatchObject({
        data: { decisions: [{ policy: "deny" }] },
        ok: true,
      });
    }
    expect(
      (
        (
          policy.structuredContent as {
            data: { decisions: Array<{ policy: string }> };
          }
        ).data.decisions as Array<{ policy: string }>
      ).map((decision) => decision.policy),
    ).toEqual(["allow", "request", "request"]);
    const relativePolicy = await (
      registered.get("policy_check") as ToolHandler
    )({
      checks: [{ operation: "read", path: "relative.json" }],
    });
    expect(relativePolicy.structuredContent).toMatchObject({
      data: {
        decisions: [
          { canonicalPath: path.join(await realpath(root), "relative.json") },
        ],
      },
      ok: true,
    });

    const documents: Array<[string, string, string[]]> = [
      [
        "data.json",
        JSON.stringify({
          "a/b": 3,
          items: [{ name: "zero" }, { name: "one" }],
        }),
        ["", "/a~1b", "/items/1/name", "/missing"],
      ],
      ["data.jsonc", '{ // comment\n "value": 4\n}', ["/value"]],
      ["data.toml", "[group]\nvalue = 5\n", ["/group/value"]],
      ["data.yaml", "group:\n  value: 6\n", ["/group/value"]],
    ];
    for (const [name, content, selectors] of documents) {
      const filePath = path.join(root, name);
      await writeFile(filePath, content);
      const result = await (registered.get("document_query") as ToolHandler)({
        filePath,
        selectors,
      });
      expect(result.isError).not.toBeTrue();
      expect(result.structuredContent).toMatchObject({
        data: { filePath: await realpath(filePath) },
        ok: true,
      });
      expect(
        String(
          (result.structuredContent as { data: { sha256: string } }).data
            .sha256,
        ),
      ).toBe(sha256(content));
      if (name === "data.json") {
        const values = (
          result.structuredContent as {
            data: {
              values: Array<{
                location: {
                  column?: number;
                  line?: number;
                  selector: string;
                };
              }>;
            };
          }
        ).data.values;
        expect(
          values.find((item) => item.location.selector === "/items/1/name")
            ?.location,
        ).toEqual({
          column: content.indexOf('"name":"one"') + 1,
          line: 1,
          selector: "/items/1/name",
        });
      }
    }

    const query = registered.get("document_query")!;
    const pointers = path.join(root, "data.json");
    const selectorsToCheck = ["/items/01", "/__proto__", "/items/0/name"];
    const read = await execute({}, () =>
      readFileSafely({
        filePath: pointers,
        mode: "ast",
        selectors: selectorsToCheck,
      }),
    );
    const expected = [
      { selector: "/items/01" },
      { selector: "/__proto__" },
      { selector: "/items/0/name", value: "zero" },
    ];
    expect(JSON.parse(read.content).values).toEqual(expected);
    expect(
      (await query({ filePath: pointers, selectors: selectorsToCheck }))
        .structuredContent,
    ).toMatchObject({
      data: {
        values: expected.map((entry) => ({ ...entry, value: entry.value })),
      },
    });
    const malformed = { filePath: pointers, selectors: ["/bad~2"] };
    await expect(
      execute({}, () => readFileSafely({ ...malformed, mode: "ast" })),
    ).rejects.toMatchObject({ code: "invalid_document_selector" });
    expect((await query(malformed)).isError).toBeTrue();

    const cases: Array<
      [string, string, string, unknown, { line: number; column: number }?]
    > = [
      ["jsonc", "[1/*,2*/,3]", "/1", 3, { line: 1, column: 10 }],
      ["jsonc", "[true//,2\r,3]", "/1", 3, { line: 2, column: 2 }],
      ["json", '{"a":{"x":1},"a":{}}', "/a/x", undefined],
      ["toml", '[other]\nname = "unrelated"\n', "/missing/name", undefined],
      ["yaml", 'other: "name"\ngroup: {name : yes}\n', "/group/name", "yes"],
    ];
    for (const [extension, source, selector, value, position] of cases) {
      const filePath = path.join(root, `location.${extension}`);
      await writeFile(filePath, source);
      const result = await query({ filePath, selectors: [selector] });
      const data = result.structuredContent?.data as { values: unknown[] };
      expect(data.values).toEqual([
        { selector, value, location: { selector, ...position } },
      ]);
    }

    const invalidSelector = await (
      registered.get("document_query") as ToolHandler
    )({
      filePath: path.join(root, "data.json"),
      selectors: ["not-a-pointer"],
    });
    expect(invalidSelector.isError).toBeTrue();
    const unsupported = path.join(root, "data.txt");
    await writeFile(unsupported, "value");
    const invalidFormat = await (
      registered.get("document_query") as ToolHandler
    )({ filePath: unsupported, selectors: [""] });
    expect(invalidFormat.isError).toBeTrue();
    const boundary = path.join(root, "projection.json");
    const selectors = ["", "", "/a~1b", "/missing"];
    for (const located of [true, false]) {
      const build = (padding: number, extra: number) => ({
        "a/b": '😀"\\' + "x".repeat(extra),
        padding: "p".repeat(padding),
      });
      const projectedBytes = (padding: number, extra: number) => {
        const doc = build(padding, extra);
        return Buffer.byteLength(
          JSON.stringify(
            selectors.map((selector) => ({
              selector,
              value:
                selector === ""
                  ? doc
                  : selector === "/a~1b"
                    ? doc["a/b"]
                    : undefined,
              ...(located
                ? {
                    location:
                      selector === "/missing"
                        ? { selector }
                        : {
                            selector,
                            line: 1,
                            column: selector === "" ? 1 : 2,
                          },
                  }
                : {}),
            })),
          ),
        );
      };
      for (const plus of [0, 1]) {
        const target = 256 * 1024 + plus;
        const extra = (target - projectedBytes(0, 0)) % 2;
        const padding = (target - projectedBytes(0, extra)) / 2;
        expect(projectedBytes(padding, extra)).toBe(target);
        await writeFile(boundary, JSON.stringify(build(padding, extra)));
        if (located) {
          const result = await registered.get("document_query")!({
            filePath: boundary,
            selectors,
          });
          expect(result.structuredContent).toMatchObject(
            plus
              ? {
                  ok: false,
                  error: { code: "document_result_too_large" },
                }
              : { ok: true },
          );
        } else {
          const read = execute({}, () =>
            readFileSafely({ filePath: boundary, mode: "ast", selectors }),
          );
          if (plus)
            await expect(read).rejects.toMatchObject({
              code: "document_result_too_large",
            });
          else
            await expect(read).resolves.toMatchObject({ resolvedMode: "ast" });
        }
      }
    }

    const largeResult = path.join(root, "large-result.json");
    await writeFile(
      largeResult,
      JSON.stringify({ value: "x".repeat(300_000) }),
    );
    const resultTooLarge = await (
      registered.get("document_query") as ToolHandler
    )({ filePath: largeResult, selectors: [""] });
    expect(resultTooLarge).toMatchObject({
      isError: true,
      structuredContent: {
        error: { code: "document_result_too_large" },
        ok: false,
      },
    });
    const largeSource = path.join(root, "large-source.json");
    await writeFile(largeSource, `{"value":"${"x".repeat(1024 * 1024)}"}`);
    const sourceTooLarge = await (
      registered.get("document_query") as ToolHandler
    )({ filePath: largeSource, selectors: ["/value"] });
    expect(sourceTooLarge).toMatchObject({
      isError: true,
      structuredContent: {
        error: { code: "document_too_large" },
        ok: false,
      },
    });
  } finally {
    await configRegistry.close();
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdg;
    if (previousAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previousAppData;
    if (previousRoots === undefined) delete process.env.AST_MCP_ROOTS;
    else process.env.AST_MCP_ROOTS = previousRoots;
    await rm(root, { force: true, recursive: true });
  }
});
