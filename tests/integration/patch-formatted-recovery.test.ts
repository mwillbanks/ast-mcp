import { expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { withConfig } from "../../src/config";
import { withMutationLifecycle } from "../../src/intelligence/mutation/lifecycle";
import { patchFiles } from "../../src/patch/engine";
import { sha256 } from "../../src/runtime/hash";
import { hermeticConfig } from "../support/hermetic-config";

test("patch journals the exact unformatted candidate bytes", async () => {
  const folder = await mkdtemp(
    path.join(os.tmpdir(), "ast-mcp-patch-formatter-"),
  );
  const root = await realpath(folder);
  const file = path.join(root, "source.ts");
  const original = "export const state: number = 1;\n";
  const replacement = "export const state: number = 2;\n";
  const candidates: Array<string | null> = [];
  try {
    await writeFile(
      path.join(root, "ast-mcp.toml"),
      'version = 2\n[[paths]]\nid = "workspace"\npath = "."\npolicies = { read = "allow", write = "allow", delete = "allow" }\n',
    );
    await writeFile(file, original);
    await withConfig(hermeticConfig(root), () =>
      withMutationLifecycle(
        {
          begin: async (plan) => {
            candidates.push(
              ...plan.files.map((entry) => entry.candidateSha256),
            );
          },
          committed: async () => {},
          complete: async () => null,
          failed: async () => {},
          rolledBack: async () => {},
        },
        async () => {
          await patchFiles({
            [file]: {
              aiderBlocks: [{ search: original, replace: replacement }],
              expectedSha256: sha256(original),
              patchStrategy: "aider_block",
            },
          });
        },
      ),
    );
    expect(candidates).toEqual([sha256(replacement)]);
    expect(await readFile(file, "utf8")).toBe(replacement);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
