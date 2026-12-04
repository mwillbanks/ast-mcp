import { expect, spyOn, test } from "bun:test";

import type { McpServer } from "@modelcontextprotocol/server";

import { IntelligenceRuntime } from "../../src/intelligence/lifecycle/service.ts";
import {
  withWorkspaceContext,
  type WorkspaceHandle,
} from "../../src/intelligence/workspace/context.ts";
import type { ConfiguredExecution } from "../../src/tools/configured.ts";
import registerIntelligenceTools, {
  GenerateInputSchema,
  GraphDiffInputSchema,
  type IntelligenceToolService,
} from "../../src/tools/intelligence.ts";

type Handler = (
  input: Record<string, unknown>,
  context: unknown,
) => Promise<{ isError?: boolean; structuredContent?: unknown }>;

test("owned intelligence services close once even when server shutdown fails", async () => {
  for (const [used, fail] of [
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ]) {
    let serverCloses = 0;
    const runtimeClose = spyOn(IntelligenceRuntime.prototype, "close");
    const work = spyOn(
      IntelligenceRuntime.prototype,
      "runIndexOperation",
    ).mockRejectedValue(new Error("Index unavailable"));
    const handlers = new Map<string, Handler>();
    const workspace = {
      workspaceId: "workspace:v1:" + "a".repeat(64),
    } as WorkspaceHandle;
    const server = {
      registerTool(name: string, _definition: unknown, handler: Handler) {
        handlers.set(name, handler);
      },
      async close() {
        serverCloses++;
        if (fail) throw new Error("server shutdown failed");
      },
    } as unknown as McpServer;
    registerIntelligenceTools(server, (async (_input, operation) =>
      withWorkspaceContext(workspace, operation)) as ConfiguredExecution);
    try {
      if (used) {
        const result = await handlers.get("index")!(
          { action: "build", workspaceId: workspace.workspaceId },
          {},
        );
        expect(result.isError).toBe(true);
      }
      const first = server.close();
      const second = server.close();
      expect(first).toBe(second);
      if (fail) await expect(first).rejects.toThrow("server shutdown failed");
      else await first;
      expect(serverCloses).toBe(1);
      expect(runtimeClose).toHaveBeenCalledTimes(used ? 1 : 0);
    } finally {
      work.mockRestore();
      runtimeClose.mockRestore();
    }
  }
});

test("generation and graph diff handlers preserve dependency failures", async () => {
  const workspace = {
    workspaceId: "workspace:v1:" + "a".repeat(64),
  } as WorkspaceHandle;
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _definition: unknown, handler: Handler) {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  const execute: ConfiguredExecution = async (_input, operation) =>
    withWorkspaceContext(workspace, operation);
  const service = new Proxy(
    {},
    {
      get: () => async () => {
        throw new Error("provider unavailable");
      },
    },
  ) as IntelligenceToolService;
  registerIntelligenceTools(server, execute, service);
  const selection = {
    generationId: "generation:v1:" + "b".repeat(64),
    workspaceId: workspace.workspaceId,
  };
  const diff = await handlers.get("graph_diff")!(
    GraphDiffInputSchema.parse({ base: selection, target: selection }),
    {},
  );
  const generated = await handlers.get("generate")!(
    GenerateInputSchema.parse({
      allowedCorpusArtifactIds: [],
      evidence: [],
      prompt: "Explain the selected evidence.",
      workspaceId: workspace.workspaceId,
    }),
    {},
  );
  for (const result of [diff, generated]) {
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      error: { message: "provider unavailable" },
    });
  }
});
