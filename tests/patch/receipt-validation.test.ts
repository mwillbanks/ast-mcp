import { expect, spyOn, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { withConfig } from "../../src/config";
import { patchFiles } from "../../src/patch/engine";
import { patchPreparationPool } from "../../src/patch/strategy/worker-client";
import { sha256 } from "../../src/runtime/hash";
import { hermeticConfig } from "../support/hermetic-config";

test("unified preview commits exactly the stored bytes and rejects stale or mixed requests", async () => {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "ast-mcp-unified-receipt-")),
  );
  const direct = path.join(root, "direct.txt");
  const file = path.join(root, "file.txt");
  const source = "a\r\nb\r\n";
  const operation = {
    patchStrategy: "unified_diff" as const,
    unifiedDiff: "@@ -1,2 +1,2 @@\n a\n-b\n+  B  \n",
    expectedSha256: sha256(source),
  };
  try {
    await Promise.all([writeFile(file, source), writeFile(direct, source)]);
    await withConfig(hermeticConfig(root), async () => {
      const preview = await patchFiles({
        [file]: { ...operation, preview: true, diff: true },
      });
      const receipt = (
        preview.files as Record<string, { previewReceipt: string }>
      )[file]!.previewReceipt;
      const commit = {
        previewReceipt: receipt,
        expectedSha256: sha256(source),
      };
      for (const extra of [
        { unifiedDiff: operation.unifiedDiff },
        { astRules: [] },
        { aiderBlocks: [] },
        { patchStrategy: "unified_diff" as const },
      ]) {
        await expect(
          patchFiles({ [file]: { ...commit, ...extra } }),
        ).rejects.toMatchObject({ code: "patch_strategy_arguments" });
      }
      await expect(
        patchFiles({
          [file]: { ...operation, expectedSha256: sha256("other") },
        }),
      ).rejects.toMatchObject({ code: "stale_hash" });
      expect(await Bun.file(file).text()).toBe(source);
      await patchFiles({ [direct]: operation });
      const spy = spyOn(patchPreparationPool, "prepare");
      try {
        await patchFiles({ [file]: commit });
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
      expect(await Bun.file(file).text()).toBe("a\r\n  B  \r\n");
      expect(await Bun.file(file).text()).toBe(await Bun.file(direct).text());
      await expect(patchFiles({ [file]: commit })).rejects.toMatchObject({
        code: "preview_receipt_unknown",
      });
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("preview receipts reject a different file and elapsed validity without writes", async () => {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "ast-mcp-receipt-validation-")),
  );
  const first = path.join(root, "first.ts");
  const second = path.join(root, "second.ts");
  const source = "const value = 1;\n";
  await Promise.all([writeFile(first, source), writeFile(second, source)]);
  try {
    await withConfig(hermeticConfig(root), async () => {
      const preview = await patchFiles({
        [first]: {
          expectedSha256: sha256(source),
          patchStrategy: "aider_block",
          aiderBlocks: [{ search: "value = 1", replace: "value = 2" }],
          preview: true,
        },
      });
      const result = (preview.files as Record<string, Record<string, unknown>>)[
        first
      ]!;
      const previewReceipt = String(result.previewReceipt);
      await expect(
        patchFiles({
          [second]: { expectedSha256: sha256(source), previewReceipt },
        }),
      ).rejects.toMatchObject({ code: "preview_receipt_file_mismatch" });
      const clock = spyOn(Date, "now").mockReturnValue(
        Date.parse(String(result.receiptExpiresAt)) + 1,
      );
      try {
        await expect(
          patchFiles({
            [first]: { expectedSha256: sha256(source), previewReceipt },
          }),
        ).rejects.toMatchObject({ code: "preview_receipt_expired" });
      } finally {
        clock.mockRestore();
      }
      expect(await Bun.file(first).text()).toBe(source);
      expect(await Bun.file(second).text()).toBe(source);
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
