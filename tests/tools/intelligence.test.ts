import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { McpServer } from "@modelcontextprotocol/server";

import * as config from "../../src/config/index.ts";
import {
  COMPLETE_GENERATION_TABLES,
  createPublicationGenerationId,
  createWorkspaceId,
  INTELLIGENCE_SCHEMA_VERSION,
  type PublicationGeneration,
  type RevisionManifestArtifactInput,
  revisionManifestArtifactIdentity,
} from "../../src/intelligence/contracts/index.ts";
import { LanceGraphRepository } from "../../src/intelligence/graph/index.ts";
import * as mutation from "../../src/intelligence/mutation/service.ts";
import { LanceIntelligenceStore } from "../../src/intelligence/storage/store.ts";
import {
  type WorkspaceHandle,
  withWorkspaceContext,
} from "../../src/intelligence/workspace/context.ts";
import * as git from "../../src/intelligence/workspace/git.ts";
import { WorkspaceRegistry } from "../../src/intelligence/workspace/registry.ts";
import type { ConfiguredExecution } from "../../src/tools/configured.ts";
import {
  createIntelligenceToolService,
  GenerateInputSchema,
  GraphDiffInputSchema,
  GraphExplainInputSchema,
  GraphPathInputSchema,
  GraphQueryInputSchema,
  IndexInputSchema,
  IndexStatusInputSchema,
  type IntelligenceToolService,
  RetrieveInputSchema,
  default as registerIntelligenceTools,
} from "../../src/tools/intelligence.ts";
import { createMockTime } from "../support/mock-time";

const identity = (namespace: string, character: string) =>
  `${namespace}:v1:${character.repeat(64)}`;

const workspace = {
  checkoutRoot: "/worktrees/feature",
  dirtyOverlayId: null,
  repositoryId: identity("repository", "a"),
  selectedRevision: {
    revisionId: identity("revision", "b"),
    selector: { kind: "index" },
  },
  storageDomain: { domainId: identity("storage-domain", "c") },
  workspaceId: identity("workspace", "d"),
} as unknown as WorkspaceHandle;

const nodeA = identity("graph-node", "e");
const nodeB = identity("graph-node", "f");
const generation = identity("generation", "1");

function publicationFixture(
  manifest: RevisionManifestArtifactInput,
  storageDomainId: string,
  workspaceId: string,
): PublicationGeneration {
  const coordinates = {
    manifestArtifactId: revisionManifestArtifactIdentity(manifest),
    revisionId: manifest.revisionId,
    storageDomainId,
    tableVersions: COMPLETE_GENERATION_TABLES.map((table) => ({
      table,
      version: 1,
    })),
    workspaceId,
  };
  return {
    ...coordinates,
    generationId: createPublicationGenerationId(coordinates),
    immutable: true,
    publishedAt: "2026-01-01T00:00:00.000Z",
    schemaVersion: INTELLIGENCE_SCHEMA_VERSION,
    state: "published",
  };
}

describe("owned intelligence tool schemas", () => {
  test("require explicit workspace scope and apply bounded defaults", () => {
    expect(
      GraphQueryInputSchema.parse({
        startNodeIds: [nodeA],
        workspaceId: workspace.workspaceId,
      }),
    ).toMatchObject({
      budget: { maxDepth: 8, pageSize: 100 },
      direction: "forward",
      operation: "traverse",
    });
    expect(() =>
      GraphQueryInputSchema.parse({ startNodeIds: [nodeA] }),
    ).toThrow();
    expect(
      GraphPathInputSchema.parse({
        sourceNodeId: nodeA,
        targetNodeId: nodeB,
        workspaceId: workspace.workspaceId,
      }).direction,
    ).toBe("forward");
    expect(
      GraphExplainInputSchema.parse({
        nodeId: nodeA,
        workspaceId: workspace.workspaceId,
      }),
    ).toMatchObject({ cursor: 0, pageSize: 50 });
    expect(
      GraphDiffInputSchema.parse({
        base: { generationId: generation, workspaceId: workspace.workspaceId },
        target: {
          generationId: generation,
          workspaceId: workspace.workspaceId,
        },
      }).pageSize,
    ).toBe(100);
    expect(
      IndexInputSchema.parse({ workspaceId: workspace.workspaceId }).action,
    ).toBe("status");
    expect(
      IndexStatusInputSchema.parse({ workspaceId: workspace.workspaceId }),
    ).toEqual({ workspaceId: workspace.workspaceId });
    expect(
      RetrieveInputSchema.parse({
        query: "find caller",
        workspaceId: workspace.workspaceId,
      }),
    ).toMatchObject({
      deniedPaths: [],
      exactSymbols: [],
      includedPaths: [],
      intent: "implementation",
      languages: [],
    });
    expect(
      GenerateInputSchema.parse({
        allowedCorpusArtifactIds: [],
        evidence: [],
        prompt: "answer",
        workspaceId: workspace.workspaceId,
      }),
    ).toMatchObject({ allowedCorpusArtifactIds: [], evidence: [] });
  });

  test("reject unknown fields and unbounded collection requests", () => {
    expect(() =>
      IndexInputSchema.parse({
        action: "collect",
        collection: { maxDeletesPerTable: 100_001 },
        workspaceId: workspace.workspaceId,
      }),
    ).toThrow();
    expect(() =>
      GraphExplainInputSchema.parse({
        nodeId: nodeA,
        secret: "ignored",
        workspaceId: workspace.workspaceId,
      }),
    ).toThrow();
  });
});

test("an idle service closes supplied runtime dependencies exactly once", async () => {
  const closed: string[] = [];
  const service = createIntelligenceToolService({
    dispatcher: {
      async analyze() {
        throw new Error("Unexpected analysis");
      },
      async close() {
        closed.push("dispatcher");
      },
    },
    parserPool: {
      async parse() {
        throw new Error("Unexpected parse");
      },
      async close(options) {
        expect(options?.drain).toBe(true);
        closed.push("parser");
      },
    },
  });
  await Promise.all([service.close?.(), service.close?.()]);
  expect(closed.sort()).toEqual(["dispatcher", "parser"]);
});

test("generation preserves evidence scope and rejects unscoped or foreign evidence before HTTP invocation", async () => {
  const time = createMockTime();
  const keyName = "AST_MCP_TEST_GENERATION_KEY";
  const previousKey = process.env[keyName];
  process.env[keyName] = "fixture-key";
  const configuration = spyOn(config, "currentConfig").mockResolvedValue({
    intelligence: {
      generation: {
        enabled: true,
        provider: {
          kind: "http",
          endpoint: "https://generation.example.invalid/answer",
          model: "fixture-model",
          apiKeyEnv: keyName,
        },
      },
    },
  } as never);
  const open = spyOn(LanceIntelligenceStore, "open").mockResolvedValue({
    latestGeneration: async () => ({
      generationId: generation,
      workspaceId: workspace.workspaceId,
    }),
    shutdownCoordinator: async () => {},
  } as never);
  const scope = {
    generationId: generation,
    repositoryId: workspace.repositoryId,
    revisionId: workspace.selectedRevision.revisionId,
    workspaceId: workspace.workspaceId,
  };
  const evidence = {
    artifactId: "fixture-artifact",
    entityId: "fixture-evidence",
    path: "value.ts",
    range: {
      startByte: 0,
      endByte: 5,
      start: { line: 0, column: 0 },
      end: { line: 0, column: 5 },
    },
    text: "value",
    scope,
  };
  const requests: RequestInit[] = [];
  const dependencies = {
    fetch: async (_input: Request | string | URL, init?: RequestInit) => {
      requests.push(init!);
      return Response.json({
        answer: "value",
        citations: [{ evidenceId: evidence.entityId, start: 0, end: 5 }],
      });
    },
  };
  const service = createIntelligenceToolService();
  const input = (items: unknown[]) =>
    GenerateInputSchema.parse({
      allowedCorpusArtifactIds: [evidence.artifactId],
      evidence: items,
      prompt: "Explain value",
      strictRead: true,
      workspaceId: workspace.workspaceId,
    });
  try {
    await expect(
      service.generate(input([evidence]), workspace, dependencies),
    ).resolves.toMatchObject({
      status: "succeeded",
      generated: { answer: "value" },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers).toMatchObject({
      authorization: "Bearer fixture-key",
    });
    const body = JSON.parse(String(requests[0]?.body));
    expect(JSON.parse(body.messages[0].content).evidence[0].scope).toEqual(
      scope,
    );
    await expect(
      service.generate(
        input([
          {
            ...evidence,
            scope: { ...scope, workspaceId: identity("workspace", "9") },
          },
        ]),
        workspace,
        dependencies,
      ),
    ).resolves.toMatchObject({
      status: "rejected",
      reason: "generation_evidence_rejected",
    });
    const { scope: omittedScope, ...unscoped } = evidence;
    void omittedScope;
    expect(() => input([unscoped])).toThrow();
    expect(requests).toHaveLength(1);
    expect(time.pending()).toBe(0);
  } finally {
    open.mockRestore();
    configuration.mockRestore();
    if (previousKey === undefined) delete process.env[keyName];
    else process.env[keyName] = previousKey;
    await service.close?.();
    time.dispose();
  }
});

test.each([100, 1])(
  "graph publication pin deadline is bounded at %i milliseconds",
  async (maxMilliseconds) => {
    const time = createMockTime();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    let shutdown = 0;
    const store = {
      latestGeneration: async () => ({
        generationId: generation,
        workspaceId: workspace.workspaceId,
      }),
      pinGeneration: async () => {
        entered.resolve();
        await release.promise;
        return {
          close: async () => {
            closed.resolve();
          },
        };
      },
      shutdownCoordinator: async () => {
        shutdown++;
      },
    };
    const open = spyOn(LanceIntelligenceStore, "open").mockResolvedValue(
      store as never,
    );
    const service = createIntelligenceToolService({
      allowEmbeddingDownload: false,
    });
    const query = service
      .graphQuery(
        GraphQueryInputSchema.parse({
          budget: { maxMilliseconds },
          startNodeIds: [nodeA],
          workspaceId: workspace.workspaceId,
        }),
        workspace,
      )
      .then(
        () => {
          throw new Error("Query bypassed its publication deadline");
        },
        (error) => error,
      );
    try {
      await Promise.race([
        entered.promise,
        query.then((error) => {
          throw error;
        }),
      ]);
      await time.advanceBy(maxMilliseconds);
      expect(await query).toMatchObject({ code: "graph_budget_exhausted" });
      expect(shutdown).toBe(1);
      release.resolve();
      await closed.promise;
      expect(time.pending()).toBe(0);
    } finally {
      release.resolve();
      await query;
      open.mockRestore();
      await service.close?.();
      time.dispose();
    }
  },
);

test("non-strict graph reads retain the observed generation when refresh completes", async () => {
  const working: WorkspaceHandle = {
    ...workspace,
    dirtyOverlayId: identity("dirty-overlay", "2"),
    selectedRevision: {
      ...workspace.selectedRevision,
      selector: { kind: "working" },
    },
    selectionWorkspaceId: identity("workspace", "2"),
  };
  const retained = publicationFixture(
    {
      dirtyOverlayId: null,
      entries: [],
      repositoryId: working.repositoryId,
      revisionId: working.selectedRevision.revisionId,
    },
    working.storageDomain.domainId,
    identity("workspace", "1"),
  );
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let observation = {
    epoch: "pending",
    pending: true,
    generationId: retained.generationId,
  };
  const time = createMockTime();
  const discover = spyOn(git, "discoverGitWorkspace").mockResolvedValue(
    working.git,
  );
  const revision = spyOn(git, "resolveRevision").mockResolvedValue(
    working.selectedRevision,
  );
  const overlay = spyOn(git, "gitDirtyOverlayId").mockResolvedValue(
    working.dirtyOverlayId,
  );
  const observe = spyOn(mutation, "observeMutationIndex").mockImplementation(
    async () => observation,
  );
  const close = spyOn({ async close() {} }, "close");
  const open = spyOn(LanceIntelligenceStore, "open").mockResolvedValue({
    async rows(_table: string, predicate: string) {
      expect(predicate).toContain(retained.generationId);
      entered.resolve();
      await released.promise;
      return [{ payload_json: JSON.stringify(retained) }];
    },
    async pinGeneration(generation: PublicationGeneration) {
      expect(generation.generationId).toBe(retained.generationId);
      return { close };
    },
    async shutdownCoordinator() {},
  } as never);
  const load = spyOn(LanceGraphRepository.prototype, "load").mockImplementation(
    async (_reader, scope) => ({
      edges: [],
      evidence: [],
      memberships: [],
      nodes: [],
      occurrences: [],
      scope,
    }),
  );
  const service = createIntelligenceToolService();
  const query = service.graphQuery(
    GraphQueryInputSchema.parse({
      operation: "components",
      startNodeIds: [nodeA],
      workspaceId: working.selectionWorkspaceId,
    }),
    working,
  );
  try {
    await Promise.race([
      entered.promise,
      query.then(() => {
        throw new Error("Graph read did not fetch the retained publication");
      }),
    ]);
    observation = {
      epoch: "clean",
      pending: false,
      generationId: identity("generation", "2"),
    };
    released.resolve();
    await expect(query).resolves.toMatchObject({
      freshness: { generationWorkspaceId: retained.workspaceId, stale: true },
      generation: retained.generationId,
      workspace: working.selectionWorkspaceId,
    });
    expect(open).toHaveBeenCalledWith(working.storageDomain, {
      access: "read-pinned",
    });
    expect(observe).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
    expect(time.pending()).toBe(0);
  } finally {
    released.resolve();
    await query.catch(() => {});
    load.mockRestore();
    open.mockRestore();
    observe.mockRestore();
    overlay.mockRestore();
    revision.mockRestore();
    discover.mockRestore();
    await service.close?.();
    time.dispose();
  }
});

test("graph diff authorizes historical publications by checkout and configuration", async () => {
  const time = createMockTime();
  const oldRevision = identity("revision", "1");
  const oldOverlay = identity("dirty-overlay", "1");
  const selected: WorkspaceHandle = {
    ...workspace,
    configurationGeneration: 2,
    selectedRevision: {
      ...workspace.selectedRevision,
      selector: { kind: "working" },
    },
    selectionWorkspaceId: identity("workspace", "2"),
  };
  const manifest = (
    revisionId: string,
    dirtyOverlayId: string | null,
  ): RevisionManifestArtifactInput => ({
    dirtyOverlayId,
    entries: [],
    repositoryId: selected.repositoryId,
    revisionId,
  });
  const publication = (
    revisionId: string,
    dirtyOverlayId: string | null,
    checkoutRoot = selected.checkoutRoot,
    configurationGeneration = selected.configurationGeneration,
  ): PublicationGeneration => {
    const storageDomainId = selected.storageDomain.domainId;
    const workspaceId = createWorkspaceId({
      canonicalCheckoutRoot: checkoutRoot,
      configurationGeneration,
      dirtyOverlayId,
      repositoryId: selected.repositoryId,
      revisionId,
      storageDomainId,
    });
    return publicationFixture(
      manifest(revisionId, dirtyOverlayId),
      storageDomainId,
      workspaceId,
    );
  };
  const current = publication(selected.selectedRevision.revisionId, null);
  selected.workspaceId = current.workspaceId;
  const historical = publication(oldRevision, oldOverlay);
  const priorConfig = publication(
    oldRevision,
    oldOverlay,
    selected.checkoutRoot,
    1,
  );
  const foreign = publication(oldRevision, oldOverlay, "/worktrees/other");
  const published = [current, historical, priorConfig, foreign];
  const closed: string[] = [];
  let manifestPayload: string | undefined = JSON.stringify(
    manifest(oldRevision, oldOverlay),
  );
  const configuration = spyOn(config, "currentConfig").mockResolvedValue({
    intelligence: { federation: { enabled: false } },
  } as never);
  const observe = spyOn(mutation, "observeMutationIndex").mockResolvedValue({
    pending: true,
  });
  const open = spyOn(
    LanceIntelligenceStore,
    "openHistoricalRead",
  ).mockResolvedValue({
    async rows(table: string, predicate: string) {
      if (table === "revision_manifests")
        return manifestPayload === undefined
          ? []
          : [{ dirty_overlay_id: oldOverlay, payload_json: manifestPayload }];
      const record = published.find((item) =>
        predicate.includes(item.generationId),
      );
      return record ? [{ payload_json: JSON.stringify(record) }] : [];
    },
    async pinGeneration(record: PublicationGeneration) {
      return {
        async close() {
          closed.push(record.generationId);
        },
      };
    },
    async shutdownCoordinator() {},
  } as never);
  const load = spyOn(LanceGraphRepository.prototype, "load").mockImplementation(
    async (_reader, scope) => ({
      edges: [],
      evidence: [],
      memberships: [],
      nodes: [],
      occurrences: [],
      scope,
    }),
  );
  const service = createIntelligenceToolService();
  const compare = (baseGenerationId: string, base = selected) =>
    service.graphDiff(
      GraphDiffInputSchema.parse({
        base: {
          generationId: baseGenerationId,
          workspaceId: base.selectionWorkspaceId,
        },
        target: {
          generationId: current.generationId,
          workspaceId: selected.selectionWorkspaceId,
        },
      }),
      base,
      selected,
    );
  try {
    await expect(compare(historical.generationId)).resolves.toMatchObject({
      base: {
        freshness: {
          dirtyOverlayId: oldOverlay,
          generationWorkspaceId: historical.workspaceId,
          stale: true,
        },
        generation: historical.generationId,
        revision: historical.revisionId,
        workspace: selected.selectionWorkspaceId,
      },
      target: { generation: current.generationId },
    });
    expect(closed).toContain(historical.generationId);
    expect(closed).toContain(current.generationId);
    expect(time.pending()).toBe(0);
    for (const generationId of [
      priorConfig.generationId,
      foreign.generationId,
      identity("generation", "2"),
    ]) {
      const closedBefore = closed.length;
      await expect(compare(generationId)).rejects.toMatchObject({
        code: "generation_unavailable",
      });
      expect(closed.slice(closedBefore)).toEqual([current.generationId]);
      expect(time.pending()).toBe(0);
    }
    await expect(
      compare(historical.generationId, {
        ...selected,
        selectedRevision: workspace.selectedRevision,
      }),
    ).rejects.toMatchObject({ code: "generation_unavailable" });
    const altered = JSON.stringify({
      ...manifest(oldRevision, oldOverlay),
      entries: [
        {
          path: "unexpected.ts",
          resolvedRelationshipsArtifactId: null,
          sourceArtifactId: identity("source", "1"),
          syntaxFactsArtifactId: identity("syntax-facts", "1"),
        },
      ],
    });
    for (const payload of [altered, "invalid JSON", undefined]) {
      manifestPayload = payload;
      const closedBefore = closed.length;
      await expect(compare(historical.generationId)).rejects.toMatchObject({
        code: "generation_unavailable",
      });
      expect(closed.slice(closedBefore)).toEqual([current.generationId]);
      expect(time.pending()).toBe(0);
    }
    expect(closed.filter((item) => item === historical.generationId)).toEqual([
      historical.generationId,
    ]);
  } finally {
    load.mockRestore();
    open.mockRestore();
    observe.mockRestore();
    configuration.mockRestore();
    await service.close?.();
    time.dispose();
  }
});

test("public status requests cannot suppress table coverage", () => {
  const input = { workspaceId: workspace.workspaceId, summaryOnly: true };
  expect(IndexStatusInputSchema.safeParse(input).success).toBe(false);
  expect(
    IndexInputSchema.safeParse({ ...input, action: "status" }).success,
  ).toBe(false);
});

test.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  "index status checks the publication epoch with strictRead=%s and summaryOnly=%s",
  async (strictRead, summaryOnly) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-tool-epoch-"));
    const working = await new WorkspaceRegistry().open({
      configurationGeneration: 1,
      directory: root,
    });
    const time = createMockTime();
    const observe = spyOn(mutation, "observeMutationIndex")
      .mockResolvedValueOnce({ epoch: "before", pending: false })
      .mockResolvedValueOnce({ epoch: "after", pending: true });
    let countReads = 0;
    const open = spyOn(LanceIntelligenceStore, "open").mockResolvedValue({
      boundedTableCounts: async () => {
        countReads++;
        return {
          counts: {},
          exhaustive: true,
          returnedTables: [],
          truncated: false,
        };
      },
      latestGeneration: async () => ({
        generationId: generation,
        workspaceId: working.workspaceId,
      }),
      shutdownCoordinator: async () => {},
    } as never);
    const service = createIntelligenceToolService();
    try {
      const status = service.indexStatus(working, {
        summaryOnly,
        strictRead,
        workspaceId: working.workspaceId,
      });
      if (strictRead) {
        await expect(status).rejects.toMatchObject({
          code: "intelligence_refresh_pending",
          retryable: true,
        });
      } else {
        await expect(status).resolves.toMatchObject({
          freshness: { stale: true },
          generation,
        });
      }
      expect(countReads).toBe(summaryOnly ? 0 : 1);
      expect(observe).toHaveBeenCalledTimes(2);
      expect(open).toHaveBeenCalledWith(working.storageDomain, {
        access: "read-only",
      });
    } finally {
      open.mockRestore();
      observe.mockRestore();
      await service.close?.();
      time.dispose();
      await rm(root, { force: true, recursive: true });
    }
  },
);

test("working index reads cancel Git freshness probes", async () => {
  const working: WorkspaceHandle = {
    ...workspace,
    selectedRevision: {
      ...workspace.selectedRevision,
      selector: { kind: "working" },
    },
  };
  const controller = new AbortController();
  const cancelled = new Error("Cancelled during Git discovery");
  const discover = spyOn(git, "discoverGitWorkspace").mockImplementation(
    async (directory) => {
      controller.abort(cancelled);
      await git.runGitRaw(directory, ["status"], undefined, (signal) => {
        expect(signal?.reason).toBe(cancelled);
        signal?.throwIfAborted();
      });
      throw new Error("Cancelled Git discovery continued");
    },
  );
  const service = createIntelligenceToolService();
  try {
    await expect(
      service.indexStatus(working, undefined, controller.signal),
    ).rejects.toBe(cancelled);
    expect(discover).toHaveBeenCalledTimes(1);
  } finally {
    discover.mockRestore();
    await service.close?.();
  }
});

test("strict index status does not wait when source changes require explicit refresh", async () => {
  const time = createMockTime();
  const observe = spyOn(mutation, "observeMutationIndex").mockResolvedValue({
    generationId: generation,
    pending: true,
    requiresRefresh: true,
  });
  const open = spyOn(LanceIntelligenceStore, "open");
  const service = createIntelligenceToolService();
  try {
    await expect(
      service.indexStatus(workspace, {
        strictRead: true,
        workspaceId: workspace.workspaceId,
      }),
    ).rejects.toMatchObject({
      code: "intelligence_refresh_pending",
      suggestedNextCall: "index with action=refresh",
    });
    expect(open).not.toHaveBeenCalled();
    expect(time.pending()).toBe(0);
  } finally {
    open.mockRestore();
    observe.mockRestore();
    await service.close?.();
    time.dispose();
  }
});

test("index status reports a pending refresh when no generation can be retained", async () => {
  const observe = spyOn(mutation, "observeMutationIndex").mockResolvedValue({
    pending: true,
  });
  const open = spyOn(LanceIntelligenceStore, "open");
  const service = createIntelligenceToolService();
  try {
    await expect(service.indexStatus(workspace)).rejects.toMatchObject({
      code: "intelligence_refresh_pending",
      retryable: true,
    });
    expect(open).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
    observe.mockRestore();
    await service.close?.();
  }
});

test("registration binds every operation to the selected workspace", async () => {
  type Handler = (
    input: Record<string, unknown>,
    context: unknown,
  ) => Promise<{ isError?: boolean; structuredContent?: unknown }>;
  const handlers = new Map<string, Handler>();
  const definitions = new Map<string, unknown>();
  const server = {
    registerTool(name: string, definition: unknown, handler: Handler) {
      definitions.set(name, definition);
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  const execute = Object.assign(
    async <T>(_args: unknown, operation: () => Promise<T>): Promise<T> =>
      withWorkspaceContext(workspace, operation),
    { workspaceRegistry: { get: async () => workspace } },
  ) as unknown as ConfiguredExecution;
  const calls: string[] = [];
  const service: IntelligenceToolService = {
    generate: async (_input, selected) =>
      calls.push(`generate:${selected.checkoutRoot}`),
    graphDiff: async (_input, base, target) =>
      calls.push(`diff:${base.checkoutRoot}:${target.checkoutRoot}`),
    graphExplain: async (_input, selected) =>
      calls.push(`explain:${selected.checkoutRoot}`),
    graphPath: async (_input, selected) =>
      calls.push(`path:${selected.checkoutRoot}`),
    graphQuery: async (_input, selected) =>
      calls.push(`query:${selected.checkoutRoot}`),
    index: async (_input, selected) =>
      calls.push(`index:${selected.checkoutRoot}`),
    indexStatus: async (selected) =>
      calls.push(`status:${selected.checkoutRoot}`),
    retrieve: async (_input, selected) =>
      calls.push(`retrieve:${selected.checkoutRoot}`),
  };
  registerIntelligenceTools(server, execute, service);

  expect([...handlers.keys()].sort()).toEqual([
    "generate",
    "graph_diff",
    "graph_explain",
    "graph_path",
    "graph_query",
    "index",
    "index_status",
    "retrieve",
  ]);
  for (const name of handlers.keys()) {
    const input =
      name === "graph_diff"
        ? {
            base: {
              generationId: generation,
              workspaceId: workspace.workspaceId,
            },
            target: {
              generationId: generation,
              workspaceId: workspace.workspaceId,
            },
          }
        : name === "retrieve"
          ? { query: "symbol", workspaceId: workspace.workspaceId }
          : name === "generate"
            ? {
                allowedCorpusArtifactIds: [],
                evidence: [],
                prompt: "answer",
                workspaceId: workspace.workspaceId,
              }
            : { workspaceId: workspace.workspaceId };
    const result = await handlers.get(name)?.(input, {});
    expect(result?.isError).not.toBeTrue();
  }
  expect(calls).toEqual([
    "query:/worktrees/feature",
    "path:/worktrees/feature",
    "explain:/worktrees/feature",
    "diff:/worktrees/feature:/worktrees/feature",
    "retrieve:/worktrees/feature",
    "generate:/worktrees/feature",
    "index:/worktrees/feature",
    "status:/worktrees/feature",
  ]);
  expect(definitions.size).toBe(8);
  for (const definition of definitions.values()) {
    const outputSchema = (
      definition as {
        outputSchema: { safeParse(value: unknown): { success: boolean } };
      }
    ).outputSchema;
    expect(outputSchema.safeParse({ data: {}, ok: true }).success).toBeFalse();
  }

  const diffMismatch = await handlers.get("graph_diff")?.(
    {
      base: { generationId: generation, workspaceId: workspace.workspaceId },
      target: {
        generationId: generation,
        workspaceId: identity("workspace", "9"),
      },
    },
    {},
  );
  expect(diffMismatch?.isError).toBeTrue();
  expect(diffMismatch?.structuredContent).toMatchObject({
    error: { code: "workspace_mismatch" },
  });

  const mismatch = await handlers.get("index_status")?.(
    { workspaceId: identity("workspace", "9") },
    {},
  );
  expect(mismatch?.isError).toBeTrue();
  expect(mismatch?.structuredContent).toMatchObject({
    error: {
      code: "workspace_mismatch",
      suggestedNextCall: "workspace_open",
    },
    ok: false,
  });
});
