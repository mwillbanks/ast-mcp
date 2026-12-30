import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { withConfig } from "../../src/config";
import { patchFile, patchFiles } from "../../src/patch/engine";
import {
  inspectFileCapabilities,
  validateStructuredCandidate,
} from "../../src/runtime/file-capabilities";
import { sha256 } from "../../src/runtime/hash";

const folders: string[] = [];
const environment = (root: string) => ({
  AST_MCP_ALLOW_EXTERNAL_ROOTS: "1",
  AST_MCP_ROOTS: root,
});

afterEach(async () => {
  await Promise.all(
    folders
      .splice(0)
      .map((folder) => rm(folder, { force: true, recursive: true })),
  );
});

async function root(prefix: string) {
  const value = await mkdtemp(path.join(os.tmpdir(), prefix));
  folders.push(value);
  return value;
}

test("validates unified diff operations before publication, including direct callers", async () => {
  const folder = await root("ast-mcp-diff-");
  const file = path.join(folder, "value.txt");
  const binary = path.join(folder, "binary");
  const json = path.join(folder, "data.json");
  const source = "x\na\nb\n";
  await writeFile(file, source);
  await writeFile(binary, "\0");
  await writeFile(json, "{}\n");
  const operation = {
    patchStrategy: "unified_diff" as const,
    expectedSha256: sha256(source),
    unifiedDiff:
      "--- a/value.txt\n+++ b/value.txt\n@@ -1,2 +1,2 @@\n a\n-b\n+B\n",
  };
  await withConfig({ cwd: folder, env: environment(folder) }, async () => {
    for (const extra of [
      { astRules: [] },
      { aiderBlocks: [] },
      { unifiedDiff: "" },
      { unifiedDiff: undefined },
      { patchStrategy: "ast" as const, astRules: [] },
      { patchStrategy: "aider_block" as const, aiderBlocks: [] },
    ]) {
      await expect(
        patchFiles({ [file]: { ...operation, ...extra } }),
      ).rejects.toMatchObject({ code: "patch_strategy_arguments" });
    }
    await expect(
      patchFiles({ [binary]: { ...operation, expectedSha256: sha256("\0") } }),
    ).rejects.toMatchObject({ code: "patch_strategy_unavailable" });
    const bytes = Buffer.from([0xff, 0x00]);
    await writeFile(binary, bytes);
    await expect(
      patchFiles({ [binary]: { ...operation, expectedSha256: sha256(bytes) } }),
    ).rejects.toMatchObject({ code: "patch_strategy_unavailable" });
    await expect(
      patchFiles({
        [json]: {
          ...operation,
          expectedSha256: sha256("{}\n"),
          unifiedDiff: "@@ -1 +1 @@\n-{}\n+{\n",
        },
      }),
    ).rejects.toMatchObject({ code: "candidate_parse_error" });
    await expect(
      patchFiles({
        [file]: {
          ...operation,
          unifiedDiff: operation.unifiedDiff + "@@ -3 +3 @@\n-missing\n+bad\n",
        },
      }),
    ).rejects.toMatchObject({ code: "unified_diff_no_match" });
    expect(await readFile(file, "utf8")).toBe(source);
    const result = await patchFile({ filePath: file, ...operation });
    expect(result).toMatchObject({ strategy: "unified_diff", operations: 1 });
    expect(await readFile(file, "utf8")).toBe("x\na\nB\n");
  });
});

test("structured capability parsers cover JSONC and YAML", async () => {
  const folder = await root("ast-mcp-structured-capability-");
  const jsonc = path.join(folder, "value.jsonc");
  const yaml = path.join(folder, "value.yaml");
  await writeFile(jsonc, '{ // comment\n  "value": 1\n}\n');
  await writeFile(yaml, "value: 1\n");

  await withConfig({ cwd: folder, env: environment(folder) }, async () => {
    const jsoncCapability = await inspectFileCapabilities(jsonc);
    const yamlCapability = await inspectFileCapabilities(yaml);
    expect(jsoncCapability.parseStatus).toBe("parseable");
    expect(yamlCapability).toMatchObject({
      intrinsic: { patch: ["ast", "aider_block", "unified_diff"] },
      parseStatus: "parseable",
    });
    await validateStructuredCandidate(jsoncCapability, '{"value":2}\n');
    await validateStructuredCandidate(yamlCapability, "value: 2\n");
  });
});

test("strategy adapters reject missing operations and disabled strategies", async () => {
  const folder = await root("ast-mcp-strategy-policy-");
  const source = path.join(folder, "value.ts");
  await writeFile(source, "export const value = 1;\n");

  await withConfig({ cwd: folder, env: environment(folder) }, async () => {
    await expect(
      patchFiles({
        [source]: {
          expectedSha256: sha256(await readFile(source, "utf8")),
          patchStrategy: "ast",
        },
      }),
    ).rejects.toMatchObject({ code: "patch_strategy_arguments" });
  });

  await writeFile(
    path.join(folder, "ast-mcp.toml"),
    [
      "version = 2",
      "[files.patch]",
      'strategies = ["ast"]',
      "[[paths]]",
      'id = "workspace"',
      'path = "."',
      'policies = { read = "allow", write = "allow" }',
      "",
    ].join("\n"),
  );

  await withConfig({ cwd: folder, env: environment(folder) }, async () => {
    await expect(
      patchFile({
        filePath: source,
        expectedSha256: sha256(await readFile(source, "utf8")),
        patchStrategy: "unified_diff",
        unifiedDiff: "@@ -1 +1 @@\n-x\n+y\n",
      }),
    ).rejects.toMatchObject({ code: "patch_strategy_unavailable" });
    await expect(
      patchFile({
        aiderBlock: { replace: "2", search: "1" },
        expectedSha256: sha256(await readFile(source, "utf8")),
        filePath: source,
        patchStrategy: "aider_block",
      }),
    ).rejects.toMatchObject({ code: "patch_strategy_unavailable" });
  });
});
