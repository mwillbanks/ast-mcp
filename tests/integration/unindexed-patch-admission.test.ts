import { expect, spyOn, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import {
  currentConfig,
  withConfig,
  withResolvedConfig,
} from "../../src/config";
import { createIdentity } from "../../src/intelligence/contracts";
import * as mutations from "../../src/intelligence/mutation";
import { activeMutationLifecycle } from "../../src/intelligence/mutation/lifecycle";
import {
  mutationTransactionLockPath,
  tryUnindexedPatchPublication,
} from "../../src/intelligence/mutation/service";
import { LanceIntelligenceStore } from "../../src/intelligence/storage/store";
import {
  WorkspaceRegistry,
  withWorkspaceContext,
} from "../../src/intelligence/workspace";
import { patchFiles, tryPatchWithoutAdmission } from "../../src/patch/engine";
import { sha256 } from "../../src/runtime/hash";
import {
  acquireMutationCoordination,
  canUseTemporaryMutationCoordination,
} from "../../src/runtime/mutation-coordination";
import { hermeticConfig } from "../support/hermetic-config";

const unsupported =
  process.platform !== "darwin" && process.platform !== "linux";

test.skipIf(unsupported)(
  "unindexed publication shares the checkout fence and preserves receipt and hash policy",
  async () => {
    const fixture = await mkdtemp(
      path.join(await realpath("/tmp"), "ast-mcp-atomic-patch-"),
    );
    const root = path.join(fixture, "project");
    const file = path.join(root, "source.ts");
    const original = "export const value = 1;\n";
    const updated = "export const value = 2;\n";
    try {
      await mkdir(root);
      await writeFile(
        path.join(root, "ast-mcp.toml"),
        'version = 2\n[[paths]]\nid = "project"\npath = "."\npolicies = { read = "allow", write = "allow", delete = "allow" }\n',
      );
      await writeFile(file, original);
      // The production fast path intentionally declines unknown or shared filesystems.
      if (!canUseTemporaryMutationCoordination(file)) return;
      await withConfig(hermeticConfig(root), async () => {
        const baseConfig = await currentConfig();
        const config = {
          ...baseConfig,
          safety: {
            ...baseConfig.safety,
            mutationLock: false,
            requireHash: true,
          },
        };
        const storagePath = path.join(fixture, "index");
        const workspace = await new WorkspaceRegistry().open({
          configurationGeneration: config.generation,
          directory: root,
          storage: { kind: "explicit", path: storagePath },
        });
        await withResolvedConfig(config, () =>
          withWorkspaceContext(workspace, async () => {
            const candidate = {
              aiderBlocks: [
                { search: original.trim(), replace: updated.trim() },
              ],
              expectedSha256: sha256(original),
              patchStrategy: "aider_block" as const,
            };
            const preview = await patchFiles({
              [file]: { ...candidate, preview: true },
            });
            const result = Object.values(
              preview.files as Record<string, Record<string, unknown>>,
            )[0]!;
            expect(result.previewReceipt).toBeString();
            const receipt = {
              expectedSha256: sha256(original),
              previewReceipt: String(result.previewReceipt),
            };
            const checkout = await acquireMutationCoordination(
              "checkout:" + (await mutationTransactionLockPath(root)),
            );
            try {
              expect(
                await tryPatchWithoutAdmission({ [file]: receipt }, undefined),
              ).toBeUndefined();
            } finally {
              await checkout.release();
            }
            expect(
              await withResolvedConfig(
                {
                  ...config,
                  safety: { ...config.safety, mutationLock: true },
                },
                () => tryPatchWithoutAdmission({ [file]: receipt }, undefined),
              ),
            ).toBeUndefined();

            const indexed = spyOn(
              LanceIntelligenceStore,
              "readMutationState",
            ).mockResolvedValueOnce({
              repositoryIndexed: true,
              legacyPayloads: [],
            });
            try {
              expect(
                await tryPatchWithoutAdmission({ [file]: receipt }, undefined),
              ).toBeUndefined();
              expect(indexed).toHaveBeenCalledTimes(1);
            } finally {
              indexed.mockRestore();
            }

            await expect(
              tryPatchWithoutAdmission(
                {
                  [file]: { ...receipt, expectedSha256: sha256(updated) },
                },
                undefined,
              ),
            ).rejects.toMatchObject({ code: "stale_hash" });
            expect(await readFile(file, "utf8")).toBe(original);
            const entries = (await readdir(root)).sort();
            const committed = await tryPatchWithoutAdmission(
              { [file]: receipt },
              undefined,
            );
            expect(committed).toMatchObject({
              files: {
                "source.ts": {
                  receiptCommitted: true,
                  sha256: sha256(updated),
                },
              },
            });
            expect(await readFile(file, "utf8")).toBe(updated);
            expect((await readdir(root)).sort()).toEqual(entries);
            expect(await readdir(fixture)).toEqual(["project"]);
            await expect(
              tryPatchWithoutAdmission({ [file]: receipt }, undefined),
            ).rejects.toMatchObject({ code: "preview_receipt_unknown" });

            const reverse = {
              patchStrategy: "unified_diff" as const,
              unifiedDiff:
                "--- a/source.ts\n+++ b/source.ts\n@@ -1 +1 @@\n-" +
                updated +
                "+" +
                original,
              expectedSha256: sha256(updated),
            };
            const submitted = tryPatchWithoutAdmission(
              { [file]: reverse },
              undefined,
            );
            reverse.unifiedDiff = "changed after submit";
            expect(await submitted).toMatchObject({
              files: {
                "source.ts": {
                  strategy: "unified_diff",
                  sha256: sha256(original),
                },
              },
            });
            expect(await readFile(file, "utf8")).toBe(original);
            const identity = spyOn(mutations, "mutationOperationId");
            try {
              const unifiedDiff = "@@ -1 +1 @@\n-" + original + "+" + updated;
              const preview = await patchFiles({
                [file]: {
                  patchStrategy: "unified_diff",
                  expectedSha256: sha256(original),
                  unifiedDiff,
                  preview: true,
                },
              });
              const { previewReceipt } = (
                preview.files as Record<string, { previewReceipt: string }>
              )["source.ts"]!;
              await patchFiles({
                [file]: { expectedSha256: sha256(original), previewReceipt },
              });
              expect(identity.mock.calls.at(-1)?.[0]).toMatchObject({
                operationDigests: [
                  { filePath: file, sha256: sha256(unifiedDiff) },
                ],
              });
              expect(await readFile(file, "utf8")).toBe(updated);
            } finally {
              identity.mockRestore();
            }
            const store = await LanceIntelligenceStore.open(
              workspace.storageDomain,
            );
            try {
              await store.publish({
                manifestArtifactId: createIdentity("revision-manifest", {
                  workspaceId: workspace.workspaceId,
                }),
                revisionId: workspace.selectedRevision.revisionId,
                workspaceId: workspace.workspaceId,
              });
            } finally {
              await store.shutdownCoordinator();
            }
            const fastPath = spyOn(
              { invoke: async () => "fast path" },
              "invoke",
            );
            const fallback = spyOn(
              {
                async invoke() {
                  expect(activeMutationLifecycle()).toBeDefined();
                  return "regular publication";
                },
              },
              "invoke",
            );
            await expect(
              tryUnindexedPatchPublication(file, undefined, fastPath, fallback),
            ).resolves.toBe("regular publication");
            expect(fastPath).not.toHaveBeenCalled();
            expect(fallback).toHaveBeenCalledTimes(1);
          }),
        );
      });
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  },
);
