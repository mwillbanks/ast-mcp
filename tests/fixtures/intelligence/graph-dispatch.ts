import assert from "node:assert/strict";

import {
  type ResolvedConfig,
  withResolvedConfig,
} from "../../../src/config/index.ts";
import type { WorkspaceHandle } from "../../../src/intelligence/workspace/context.ts";
import { ProjectRuntimes } from "../../../src/server/project-runtimes.ts";
import { GraphDiffInputSchema } from "../../../src/tools/intelligence.ts";
import { createMockTime } from "../../support/mock-time.ts";

const baseConfig = { generation: 1 } as ResolvedConfig;
const targetConfig = { generation: 2 } as ResolvedConfig;
const base = {
  checkoutRoot: "/worktrees/base",
  workspaceId: "workspace:v1:" + "a".repeat(64),
} as WorkspaceHandle;
const target = {
  checkoutRoot: "/worktrees/target",
  workspaceId: "workspace:v1:" + "b".repeat(64),
} as WorkspaceHandle;
const input = GraphDiffInputSchema.parse({
  base: {
    generationId: "generation:v1:" + "a".repeat(64),
    workspaceId: base.workspaceId,
  },
  target: {
    generationId: "generation:v1:" + "b".repeat(64),
    workspaceId: target.workspaceId,
  },
});
const controller = new AbortController();
const time = createMockTime();
const runtimes = new ProjectRuntimes(
  new URL("./graph-dispatch-entry.ts", import.meta.url).href,
);
try {
  const args = [input, base, target, controller.signal, targetConfig] as const;
  const result = (await withResolvedConfig(baseConfig, () =>
    runtimes.intelligence.graphDiff(...args),
  )) as { args: unknown[]; config: unknown; workspace: unknown };
  assert.equal(result.config, baseConfig);
  assert.equal(result.workspace, base);
  assert.equal(result.args.length, args.length);
  args.forEach((argument, index) => assert.equal(result.args[index], argument));
} finally {
  try {
    await runtimes.close();
    assert.equal(time.pending(), 0);
  } finally {
    time.dispose();
  }
}
