import { expect, test } from "bun:test";

import type { ResolvedConfig } from "../../src/config/index.ts";
import { observeMutationIndex } from "../../src/intelligence/mutation/service.ts";
import type { WorkspaceHandle } from "../../src/intelligence/workspace/context.ts";
import { createGraphIntelligence } from "../../src/server/graph-intelligence.ts";

test("graph observations forward the selected configuration and cancellation", async () => {
  const defaultConfig = { generation: 1 } as ResolvedConfig;
  const targetConfig = { generation: 2 } as ResolvedConfig;
  const workspace = {
    workspaceId: "workspace:v1:" + "a".repeat(64),
  } as WorkspaceHandle;
  const controller = new AbortController();
  const cancelled = new Error("Cancelled by host");
  const seenConfigurations: ResolvedConfig[] = [];
  const graph = await createGraphIntelligence(
    async (selected, config, signal) => {
      expect(selected).toBe(workspace);
      seenConfigurations.push(config);
      if (config === targetConfig) {
        expect(signal).toBe(controller.signal);
        controller.abort(cancelled);
        signal?.throwIfAborted();
      }
      return { pending: false };
    },
  );

  await expect(
    graph.run(defaultConfig, undefined, workspace, () =>
      observeMutationIndex(workspace),
    ),
  ).resolves.toEqual({ pending: false });
  await expect(
    graph.run(defaultConfig, undefined, workspace, () =>
      observeMutationIndex(workspace, targetConfig, controller.signal),
    ),
  ).rejects.toBe(cancelled);
  expect(seenConfigurations).toEqual([defaultConfig, targetConfig]);
});
