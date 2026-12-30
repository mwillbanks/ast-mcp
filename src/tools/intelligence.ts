import { setTimeout as sleep } from "node:timers/promises";

import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import { currentConfig, type ResolvedConfig } from "../config/index.ts";
import { toolFailure, toolSuccess } from "../helpers/mcp-schema.ts";
import {
  createWorkspaceId,
  GenerationIdSchema,
  GraphEdgeKindSchema,
  GraphNodeIdSchema,
  type PublicationGeneration,
  PublicationGenerationSchema,
  ResolutionStatusSchema,
  type RevisionManifestArtifactInput,
  revisionManifestArtifactIdentity,
  RevisionManifestArtifactInputSchema,
  WorkspaceIdSchema,
} from "../intelligence/contracts/index.ts";
import {
  GenerationBudgetSchema,
  GenerationEvidenceSchema,
} from "../intelligence/generation/types.ts";
import {
  createGraphAlgorithmExecutionContext,
  createGraphLoadState,
  diffRevisionGraphs,
  expandImpact,
  type GraphAlgorithmBudget,
  type GraphAlgorithmExecutionContext,
  type GraphAlgorithmSnapshot,
  type GraphLoadOptions,
  type GraphSnapshot,
  LanceGraphRepository,
  shortestPath,
  stronglyConnectedComponents,
  traverseGraph,
} from "../intelligence/graph/index.ts";
import type {
  IntelligenceRuntime,
  IntelligenceRuntimeOptions,
} from "../intelligence/lifecycle/service.ts";
import {
  assertPublishedMutationGeneration,
  type MutationIndexObservation,
  observeMutationIndex,
  withDeferredIndexPublication,
  withFreshMutationRead,
} from "../intelligence/mutation/service.ts";
import { RetrievalBudgetSchema } from "../intelligence/retrieval/types.ts";
import { LanceIntelligenceStore } from "../intelligence/storage/store.ts";
import {
  currentWorkspace,
  type WorkspaceHandle,
  withWorkspaceContext,
} from "../intelligence/workspace/context.ts";
import {
  discoverGitWorkspace,
  gitDirtyOverlayId,
  resolveRevision,
  withWorkspaceGitContext,
} from "../intelligence/workspace/git.ts";
import type { ConfiguredExecution } from "./configured.ts";
import { IntelligenceOutputSchemas } from "./intelligence-output.ts";

const WorkspaceRequestSchema = z.object({
  workspaceId: WorkspaceIdSchema,
});

const IndexReadInputSchema = WorkspaceRequestSchema.extend({
  strictRead: z
    .boolean()
    .optional()
    .describe("Wait for refresh; false (default) permits stale."),
});

export const GraphBudgetInputSchema = z
  .object({
    maxBytes: z
      .number()
      .int()
      .positive()
      .max(64 * 1024 * 1024)
      .default(1_000_000),
    maxDepth: z.number().int().nonnegative().max(1_000).default(8),
    maxEdges: z.number().int().positive().max(1_000_000).default(10_000),
    maxMilliseconds: z.number().int().positive().max(120_000).default(5_000),
    maxNodes: z.number().int().positive().max(1_000_000).default(5_000),
    pageSize: z.number().int().positive().max(10_000).default(100),
  })
  .strict()
  .default({
    maxBytes: 1_000_000,
    maxDepth: 8,
    maxEdges: 10_000,
    maxMilliseconds: 5_000,
    maxNodes: 5_000,
    pageSize: 100,
  });

const GraphFiltersSchema = z.object({
  edgeKinds: z.array(GraphEdgeKindSchema).max(32).optional(),
  resolutionStatuses: z.array(ResolutionStatusSchema).max(8).optional(),
});

export const GraphQueryInputSchema = IndexReadInputSchema.extend({
  budget: GraphBudgetInputSchema,
  cursor: z.string().min(1).max(8_192).optional(),
  direction: z.enum(["forward", "reverse"]).default("forward"),
  edgeKinds: GraphFiltersSchema.shape.edgeKinds,
  operation: z.enum(["traverse", "impact", "components"]).default("traverse"),
  resolutionStatuses: GraphFiltersSchema.shape.resolutionStatuses,
  startNodeIds: z.array(GraphNodeIdSchema).min(1).max(1_000),
}).strict();

export const GraphPathInputSchema = IndexReadInputSchema.extend({
  budget: GraphBudgetInputSchema,
  direction: z.enum(["forward", "reverse"]).default("forward"),
  edgeKinds: GraphFiltersSchema.shape.edgeKinds,
  resolutionStatuses: GraphFiltersSchema.shape.resolutionStatuses,
  sourceNodeId: GraphNodeIdSchema,
  targetNodeId: GraphNodeIdSchema,
}).strict();

export const GraphExplainInputSchema = IndexReadInputSchema.extend({
  budget: GraphBudgetInputSchema,
  cursor: z.number().int().nonnegative().default(0),
  nodeId: GraphNodeIdSchema,
  pageSize: z.number().int().positive().max(1_000).default(50),
}).strict();

const GraphDiffScopeSchema = z
  .object({
    generationId: GenerationIdSchema,
    workspaceId: WorkspaceIdSchema,
  })
  .strict();

export const GraphDiffInputSchema = z
  .object({
    base: GraphDiffScopeSchema,
    budget: GraphBudgetInputSchema,
    cursor: z.string().min(1).max(8_192).optional(),
    federation: z.boolean().default(false),
    pageSize: z.number().int().positive().max(10_000).default(100),
    target: GraphDiffScopeSchema,
  })
  .strict();

export const IndexInputSchema = IndexReadInputSchema.extend({
  action: z
    .enum(["build", "refresh", "verify", "collect", "status"])
    .default("status"),
  collection: z
    .object({
      keepFailedJobsForDays: z
        .number()
        .int()
        .nonnegative()
        .max(3_650)
        .optional(),
      keepPublishedGenerations: z
        .number()
        .int()
        .positive()
        .max(10_000)
        .optional(),
      maxDeletesPerTable: z.number().int().positive().max(100_000).optional(),
      pinGraceSeconds: z.number().int().nonnegative().max(86_400).optional(),
      unreachableArtifactDays: z
        .number()
        .int()
        .nonnegative()
        .max(3_650)
        .optional(),
    })
    .strict()
    .optional(),
}).strict();

export const IndexStatusInputSchema = IndexReadInputSchema.extend({
  maxRowsPerTable: z.number().int().positive().max(100_000).optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
}).strict();

// Internal callers can request only the generation and freshness. Public
// status schemas remain strict and always return counts and coverage.
type IndexStatusRequest = z.infer<typeof IndexStatusInputSchema> & {
  summaryOnly?: boolean;
};

export const RetrieveInputSchema = IndexReadInputSchema.extend({
  budget: RetrievalBudgetSchema.optional(),
  deniedPaths: z.array(z.string().min(1).max(4_096)).default([]),
  exactSymbols: z.array(z.string().min(1).max(1_024)).default([]),
  includedPaths: z.array(z.string().min(1).max(4_096)).default([]),
  intent: z
    .enum(["implementation", "behavior", "documentation"])
    .default("implementation"),
  languages: z.array(z.string().min(1).max(128)).default([]),
  query: z.string().min(1).max(1_000_000),
  semantic: z.boolean().optional(),
}).strict();

const PublicEvidenceSchema = GenerationEvidenceSchema.extend({
  range: z
    .object({
      startByte: z.number().int().nonnegative(),
      endByte: z.number().int().nonnegative(),
      start: z.object({
        line: z.number().int().nonnegative(),
        column: z.number().int().nonnegative(),
      }),
      end: z.object({
        line: z.number().int().nonnegative(),
        column: z.number().int().nonnegative(),
      }),
    })
    .strict(),
});

export const GenerateInputSchema = IndexReadInputSchema.extend({
  allowedCorpusArtifactIds: z.array(z.string().min(1).max(1_024)),
  budget: GenerationBudgetSchema.optional(),
  evidence: z.array(PublicEvidenceSchema),
  prompt: z.string().min(1).max(1_000_000),
}).strict();

type GraphQueryInput = z.infer<typeof GraphQueryInputSchema>;
type GraphPathInput = z.infer<typeof GraphPathInputSchema>;
type GraphExplainInput = z.infer<typeof GraphExplainInputSchema>;
type GraphDiffInput = z.infer<typeof GraphDiffInputSchema>;
type IndexInput = z.infer<typeof IndexInputSchema>;
type RetrieveInput = z.infer<typeof RetrieveInputSchema>;
type GenerateInput = z.infer<typeof GenerateInputSchema>;

export interface IntelligenceToolService {
  close?(): Promise<void>;
  graphDiff(
    input: GraphDiffInput,
    base: WorkspaceHandle,
    target: WorkspaceHandle,
    signal?: AbortSignal,
    targetConfig?: Readonly<ResolvedConfig>,
  ): Promise<unknown>;
  graphExplain(
    input: GraphExplainInput,
    workspace: WorkspaceHandle,
    signal?: AbortSignal,
  ): Promise<unknown>;
  graphPath(
    input: GraphPathInput,
    workspace: WorkspaceHandle,
    signal?: AbortSignal,
  ): Promise<unknown>;
  graphQuery(
    input: GraphQueryInput,
    workspace: WorkspaceHandle,
    signal?: AbortSignal,
  ): Promise<unknown>;
  generate(
    input: GenerateInput,
    workspace: WorkspaceHandle,
    dependencies?: ConfiguredExecution["generationDependencies"],
    signal?: AbortSignal,
  ): Promise<unknown>;
  index(
    input: IndexInput,
    workspace: WorkspaceHandle,
    signal?: AbortSignal,
  ): Promise<unknown>;
  indexStatus(
    workspace: WorkspaceHandle,
    input?: IndexStatusRequest,
    signal?: AbortSignal,
  ): Promise<unknown>;
  retrieve(
    input: RetrieveInput,
    workspace: WorkspaceHandle,
    signal?: AbortSignal,
  ): Promise<unknown>;
}

function workspaceFor(workspaceId: string): WorkspaceHandle {
  const workspace = currentWorkspace();
  if (
    !workspace ||
    (workspace.selectionWorkspaceId ?? workspace.workspaceId) !== workspaceId
  )
    throw Object.assign(new Error("Explicit workspace context is required"), {
      code: "workspace_mismatch",
      retryable: true,
      suggestedNextCall: "workspace_open",
    });
  return workspace;
}

function algorithmSnapshot(snapshot: GraphSnapshot): GraphAlgorithmSnapshot {
  const evidence = new Map<string, GraphSnapshot["evidence"]>();
  for (const item of snapshot.evidence)
    evidence.set(item.edgeId, [...(evidence.get(item.edgeId) ?? []), item]);
  const occurrences = new Map(
    snapshot.occurrences.map((item) => [item.occurrenceId, item]),
  );
  return {
    generationId: snapshot.scope.generationId,
    memberships: snapshot.memberships,
    nodes: snapshot.nodes,
    relationships: snapshot.edges.map((edge) => {
      const edgeEvidence = evidence.get(edge.edgeId) ?? [];
      return {
        edge,
        evidence: edgeEvidence,
        occurrences: edgeEvidence.flatMap((item) => {
          const occurrence = occurrences.get(item.occurrenceId);
          return occurrence ? [occurrence] : [];
        }),
      };
    }),
    revisionId: snapshot.scope.revisionId,
  };
}

async function withStore<T>(
  workspace: WorkspaceHandle,
  operation: (store: LanceIntelligenceStore) => Promise<T>,
  access:
    | "read-only"
    | "read-pinned"
    | "read-write"
    | "historical" = "read-write",
): Promise<T> {
  const store =
    access === "historical"
      ? await LanceIntelligenceStore.openHistoricalRead(workspace.storageDomain)
      : await LanceIntelligenceStore.open(workspace.storageDomain, { access });
  try {
    return await operation(store);
  } finally {
    await store.shutdownCoordinator();
  }
}

function withFreshStore<T>(
  workspace: WorkspaceHandle,
  operation: (store: LanceIntelligenceStore, expected?: string) => Promise<T>,
  access: "read-only" | "read-write" = "read-write",
): Promise<T> {
  return withFreshMutationRead(workspace, (expected) =>
    withStore(workspace, (store) => operation(store, expected), access),
  );
}

interface IndexReadOptions {
  strictRead?: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}

function indexRefreshPending() {
  return Object.assign(new Error("Intelligence index requires a refresh"), {
    code: "intelligence_refresh_pending",
    retryable: true,
    suggestedNextCall: "index with action=refresh",
  });
}

async function workingContent(
  workspace: WorkspaceHandle,
  signal?: AbortSignal,
): Promise<string | null> {
  if (workspace.selectedRevision.selector.kind !== "working") return null;
  return withWorkspaceGitContext({ signal }, async () => {
    signal?.throwIfAborted();
    const git = await discoverGitWorkspace(workspace.checkoutRoot);
    const revision = await resolveRevision(git, workspace.repositoryId, {
      kind: "working",
    });
    const overlay = await gitDirtyOverlayId(
      git,
      workspace.repositoryId,
      revision.revisionId,
      workspace.storageDomain.storagePath,
    );
    signal?.throwIfAborted();
    return JSON.stringify([revision.revisionId, overlay]);
  });
}

async function withIndexRead<T extends object>(
  workspace: WorkspaceHandle,
  { strictRead, timeoutMs, signal }: IndexReadOptions,
  operation: (
    observation: MutationIndexObservation,
    remainingMs?: number,
  ) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const content = await workingContent(workspace, signal);
  const selectedContent =
    workspace.selectedRevision.selector.kind === "working"
      ? JSON.stringify([
          workspace.selectedRevision.revisionId,
          workspace.dirtyOverlayId,
        ])
      : null;
  if (content !== selectedContent) throw indexRefreshPending();
  const deadline = strictRead ? performance.now() + timeoutMs : undefined;
  let before = await observeMutationIndex(workspace, undefined, signal);
  while (strictRead && before.pending) {
    if (before.requiresRefresh) throw indexRefreshPending();
    const remaining = (deadline ?? 0) - performance.now();
    if (remaining <= 0) throw indexRefreshPending();
    await sleep(Math.min(25, remaining), undefined, { signal });
    before = await observeMutationIndex(workspace, undefined, signal);
  }
  if (before.pending && !before.generationId) throw indexRefreshPending();
  const remaining =
    deadline === undefined
      ? undefined
      : Math.floor(deadline - performance.now());
  if (remaining !== undefined && remaining <= 0) throw indexRefreshPending();
  signal?.throwIfAborted();
  const result = await operation(before, remaining);
  signal?.throwIfAborted();
  if (deadline !== undefined && performance.now() >= deadline)
    throw indexRefreshPending();
  if (workspace.selectedRevision.selector.kind !== "working") return result;
  const after = await observeMutationIndex(workspace, undefined, signal);
  const contentChanged = content !== (await workingContent(workspace, signal));
  if (
    !before.pending &&
    !after.pending &&
    before.epoch === after.epoch &&
    !contentChanged
  )
    return result;
  if (strictRead) throw indexRefreshPending();
  const freshness =
    "freshness" in result && typeof result.freshness === "object"
      ? result.freshness
      : undefined;
  return {
    ...result,
    freshness: {
      ...freshness,
      ...(freshness && "reason" in freshness
        ? { reason: "index_refresh_pending" }
        : {}),
      stale: true,
    },
  };
}

function withGraphRead<T extends object>(
  input: { budget: GraphAlgorithmBudget; strictRead?: boolean },
  workspace: WorkspaceHandle,
  signal: AbortSignal | undefined,
  selectScope: (
    budget: GraphAlgorithmBudget,
  ) => Omit<GraphLoadOptions, "budget" | "state">,
  operation: (
    execution: ReturnType<typeof graphExecution>,
    snapshot: GraphSnapshot,
    budget: GraphAlgorithmBudget,
  ) => T,
): Promise<T> {
  return withIndexRead(
    workspace,
    {
      strictRead: input.strictRead,
      timeoutMs: input.budget.maxMilliseconds,
      signal,
    },
    (observation, remaining) =>
      withStore(
        workspace,
        async (store) => {
          const budget = {
            ...input.budget,
            maxMilliseconds: remaining ?? input.budget.maxMilliseconds,
          };
          const execution = graphExecution(budget);
          const snapshot = await loadLatest(
            store,
            workspace,
            scopedGraphLoad(budget, execution, selectScope(budget)),
            observation,
            signal,
          );
          return operation(execution, snapshot, budget);
        },
        observation.generationId ? "read-pinned" : "read-write",
      ),
  );
}

function remainingGraphLoadMilliseconds(
  options?: GraphLoadOptions,
): number | undefined {
  if (!options?.budget) return undefined;
  const remaining = Math.floor(options.budget.deadline - performance.now());
  if (remaining > 0) return remaining;
  options.state?.exhaustedReasons.add("milliseconds");
  throw Object.assign(new Error("Graph load exceeded its time budget"), {
    code: "graph_budget_exhausted",
    retryable: true,
    suggestedNextCall: "retry with a larger maxMilliseconds budget",
  });
}

async function pinGraphGeneration(
  store: LanceIntelligenceStore,
  generation: PublicationGeneration,
  options?: GraphLoadOptions,
) {
  const timeoutMs = remainingGraphLoadMilliseconds(options);
  if (timeoutMs === undefined)
    return store.pinGeneration(generation, "mcp-intelligence-tool");
  const pending = store.pinGeneration(
    generation,
    "mcp-intelligence-tool",
    timeoutMs,
  );
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          options?.state?.exhaustedReasons.add("milliseconds");
          reject(
            Object.assign(
              new Error("Graph reader setup exceeded its time budget"),
              {
                code: "graph_budget_exhausted",
                retryable: true,
                suggestedNextCall: "retry with a larger maxMilliseconds budget",
              },
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    void pending.then((reader) => reader.close()).catch(() => {});
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function readPublication(
  store: LanceIntelligenceStore,
  generationId: string,
  timeoutMs: number,
): Promise<PublicationGeneration | null> {
  const [publication] = await store.rows(
    "publications",
    `generation_id = '${generationId.replaceAll("'", "''")}'`,
    { limit: 1, timeoutMs },
  );
  if (!publication) return null;
  const generation = PublicationGenerationSchema.parse(
    JSON.parse(String(publication.payload_json)),
  );
  return generation.generationId === generationId ? generation : null;
}

async function readIndexGeneration(
  store: LanceIntelligenceStore,
  workspace: WorkspaceHandle,
  { generationId, pending }: MutationIndexObservation,
  timeoutMs = 5_000,
  signal?: AbortSignal,
): Promise<PublicationGeneration | null> {
  const generation = generationId
    ? await readPublication(store, generationId, timeoutMs)
    : await store.latestGeneration(workspace.workspaceId, { timeoutMs });
  signal?.throwIfAborted();
  if (
    generationId &&
    (generation?.revisionId !== workspace.selectedRevision.revisionId ||
      generation.storageDomainId !== workspace.storageDomain.domainId)
  )
    return null;
  // A pending observation authorizes only the generation it retained.
  if (
    generation &&
    generation.workspaceId !== workspace.workspaceId &&
    (!pending || generation.generationId !== generationId)
  )
    return null;
  return generation;
}

function generationUnavailable() {
  return Object.assign(
    new Error("Requested generation is unavailable for this workspace"),
    {
      code: "generation_unavailable",
      retryable: true,
      suggestedNextCall: "index_status",
    },
  );
}

async function loadLatest(
  store: LanceIntelligenceStore,
  workspace: WorkspaceHandle,
  options: GraphLoadOptions,
  observation: MutationIndexObservation,
  signal?: AbortSignal,
): Promise<GraphSnapshot> {
  const generation = await readIndexGeneration(
    store,
    workspace,
    observation,
    remainingGraphLoadMilliseconds(options),
    signal,
  );
  assertPublishedMutationGeneration(
    observation.generationId,
    generation?.generationId,
  );
  if (!generation) throw generationUnavailable();
  return loadGraphGeneration(store, workspace, generation, options);
}

async function authorizeGraphPublication(
  store: LanceIntelligenceStore,
  workspace: WorkspaceHandle,
  generation: PublicationGeneration,
  options: GraphLoadOptions,
): Promise<WorkspaceHandle["dirtyOverlayId"]> {
  if (generation.storageDomainId !== workspace.storageDomain.domainId)
    throw generationUnavailable();
  if (
    generation.workspaceId === workspace.workspaceId &&
    generation.revisionId === workspace.selectedRevision.revisionId
  )
    return workspace.dirtyOverlayId;
  if (workspace.selectedRevision.selector.kind !== "working")
    throw generationUnavailable();

  // The immutable manifest supplies the historical overlay for the checkout identity.
  const [manifest] = await store.rows(
    "revision_manifests",
    `artifact_id = '${generation.manifestArtifactId}' AND repository_id = '${workspace.repositoryId}' AND revision_id = '${generation.revisionId}'`,
    { limit: 1, timeoutMs: remainingGraphLoadMilliseconds(options) },
  );
  if (!manifest || typeof manifest.payload_json !== "string")
    throw generationUnavailable();
  let input: RevisionManifestArtifactInput;
  try {
    input = RevisionManifestArtifactInputSchema.parse(
      JSON.parse(manifest.payload_json),
    );
  } catch {
    throw generationUnavailable();
  }
  if (
    input.repositoryId !== workspace.repositoryId ||
    input.revisionId !== generation.revisionId ||
    input.dirtyOverlayId !== manifest.dirty_overlay_id ||
    revisionManifestArtifactIdentity(input) !== generation.manifestArtifactId ||
    generation.workspaceId !==
      createWorkspaceId({
        canonicalCheckoutRoot: workspace.checkoutRoot,
        configurationGeneration: workspace.configurationGeneration,
        dirtyOverlayId: input.dirtyOverlayId,
        repositoryId: workspace.repositoryId,
        revisionId: generation.revisionId,
        storageDomainId: generation.storageDomainId,
      })
  )
    throw generationUnavailable();
  return input.dirtyOverlayId;
}

async function loadGraphGeneration(
  store: LanceIntelligenceStore,
  workspace: WorkspaceHandle,
  generation: PublicationGeneration,
  options: GraphLoadOptions,
): Promise<GraphSnapshot> {
  const reader = await pinGraphGeneration(store, generation, options);
  try {
    remainingGraphLoadMilliseconds(options);
    return await new LanceGraphRepository(store).load(
      reader,
      {
        generationId: generation.generationId,
        repositoryId: workspace.repositoryId,
        revisionId: generation.revisionId,
        workspaceId: generation.workspaceId,
      },
      {
        ...workspace,
        selectedRevision: {
          ...workspace.selectedRevision,
          revisionId: generation.revisionId,
        },
        workspaceId: generation.workspaceId,
      },
      options,
    );
  } finally {
    await reader.close();
  }
}

function withoutWorkspaceId<T extends { workspaceId: string }>(
  input: T,
): Omit<T, "workspaceId" | "strictRead"> {
  const { workspaceId, strictRead, ...request } = input as T & {
    strictRead?: boolean;
  };
  void workspaceId;
  void strictRead;
  return request;
}

function commonResult(
  workspace: WorkspaceHandle,
  generationId: string | null,
  generationWorkspaceId?: string,
) {
  return {
    freshness: {
      dirtyOverlayId: workspace.dirtyOverlayId,
      ...(generationWorkspaceId &&
      generationWorkspaceId !== workspace.workspaceId
        ? { generationWorkspaceId }
        : {}),
      revisionId: workspace.selectedRevision.revisionId,
    },
    generation: generationId,
    repository: workspace.repositoryId,
    revision: workspace.selectedRevision.revisionId,
    storage: workspace.storageDomain,
    workspace: workspace.selectionWorkspaceId ?? workspace.workspaceId,
  };
}

function graphExecution(budget: GraphAlgorithmBudget): {
  context: GraphAlgorithmExecutionContext;
  state: ReturnType<typeof createGraphLoadState>;
} {
  const state = createGraphLoadState();
  return {
    context: createGraphAlgorithmExecutionContext(
      budget,
      state.exhaustedReasons,
    ),
    state,
  };
}

function scopedGraphLoad(
  budget: GraphAlgorithmBudget,
  execution: ReturnType<typeof graphExecution>,
  scope: Omit<GraphLoadOptions, "budget" | "state">,
): GraphLoadOptions {
  return {
    ...scope,
    budget: {
      deadline: execution.context.deadline,
      maxBytes: budget.maxBytes,
      maxEdges: budget.maxEdges,
      maxNodes: budget.maxNodes,
    },
    state: execution.state,
  };
}

async function readIndexStatus(
  workspace: WorkspaceHandle,
  input?: Pick<
    IndexStatusRequest,
    "strictRead" | "timeoutMs" | "maxRowsPerTable" | "summaryOnly"
  >,
  signal?: AbortSignal,
) {
  const timeoutMs = input?.timeoutMs ?? 5_000;
  return withIndexRead(
    workspace,
    { strictRead: input?.strictRead, timeoutMs, signal },
    (observation, remaining) =>
      withStore(
        workspace,
        async (store) => {
          const expected = observation.generationId;
          const started = performance.now();
          const budget = remaining ?? timeoutMs;
          const latest =
            budget > 0
              ? await readIndexGeneration(
                  store,
                  workspace,
                  observation,
                  budget,
                  signal,
                )
              : null;
          if (budget > 0)
            assertPublishedMutationGeneration(expected, latest?.generationId);
          const summary = commonResult(
            workspace,
            latest?.generationId ?? null,
            latest?.workspaceId,
          );
          if (input?.summaryOnly) return summary;
          const maxRowsPerTable = input?.maxRowsPerTable ?? 10_000;
          const bounded = await store.boundedTableCounts({
            maxRowsPerTable,
            timeoutMs: Math.max(
              0,
              budget - Math.floor(performance.now() - started),
            ),
          });
          return {
            ...summary,
            action: "status",
            counts: bounded.counts,
            coverage: {
              exhaustive: bounded.exhaustive,
              maxRowsPerTable,
              returnedTables: bounded.returnedTables,
              timeoutMs,
              truncated: bounded.truncated,
            },
          };
        },
        observation.generationId ? "read-pinned" : "read-only",
      ),
  );
}

export function createIntelligenceToolService(
  runtimeOptions: IntelligenceRuntimeOptions = {},
): IntelligenceToolService {
  const loadRuntime = () =>
    import("../intelligence/lifecycle/service.ts").then(
      ({ IntelligenceRuntime }) => new IntelligenceRuntime(runtimeOptions),
    );
  let runtime: Promise<IntelligenceRuntime> | undefined;
  let closed = false;
  function indexRuntime() {
    if (closed) throw new Error("intelligence_runtime_closed");
    return (runtime ??= loadRuntime());
  }
  return {
    async close() {
      closed = true;
      // Injected resources may already be live, even if no request used them.
      if (runtimeOptions.parserPool || runtimeOptions.dispatcher)
        runtime ??= loadRuntime();
      await (await runtime)?.close();
    },
    async generate(input, workspace, dependencies, signal) {
      return withIndexRead(
        workspace,
        {
          strictRead: input.strictRead,
          timeoutMs: input.budget?.timeoutMs ?? 10_000,
          signal,
        },
        async (observation, remaining) => {
          const expected = observation.generationId;
          const config = await currentConfig();
          const configured = config.intelligence.generation;
          const provider =
            configured.provider?.kind === "http"
              ? {
                  apiKey: configured.provider.apiKeyEnv
                    ? (process.env[configured.provider.apiKeyEnv] ?? null)
                    : null,
                  endpoint: configured.provider.endpoint,
                  kind: "http" as const,
                  model: configured.provider.model,
                }
              : configured.provider;
          const latest = await withStore(
            workspace,
            (store) =>
              readIndexGeneration(
                store,
                workspace,
                observation,
                remaining,
                signal,
              ),
            expected ? "read-pinned" : "read-write",
          );
          assertPublishedMutationGeneration(expected, latest?.generationId);
          if (!latest) throw new Error("generation_unavailable");
          const scope = {
            generationId: latest.generationId,
            repositoryId: workspace.repositoryId,
            revisionId: workspace.selectedRevision.revisionId,
            workspaceId: latest.workspaceId,
          };
          const { generateWithEvidence } =
            await import("../intelligence/generation/service.ts");
          return generateWithEvidence(
            null,
            {
              ...withoutWorkspaceId(input),
              ...(remaining === undefined
                ? {}
                : {
                    budget: GenerationBudgetSchema.parse({
                      ...input.budget,
                      timeoutMs: remaining,
                    }),
                  }),
              enabled: configured.enabled,
              provider,
              scope,
              signal,
            },
            dependencies,
          );
        },
      );
    },
    async graphDiff(input, base, target, signal, targetConfig) {
      const crossRepository = base.repositoryId !== target.repositoryId;
      const federationEnabled = (await currentConfig()).intelligence.federation
        .enabled;
      if (crossRepository && (!input.federation || !federationEnabled))
        throw Object.assign(
          new Error("Cross-repository graph diff requires federation=true"),
          {
            code: "cross_repository_federation_required",
            retryable: true,
            suggestedNextCall: "graph_diff with federation=true",
          },
        );
      const budget = input.budget as GraphAlgorithmBudget;
      const execution = graphExecution(budget);
      const loadOptions = scopedGraphLoad(budget, execution, {});
      const load = (
        workspace: WorkspaceHandle,
        generationId: string,
        config?: Readonly<ResolvedConfig>,
      ) =>
        withWorkspaceContext(workspace, async () => {
          const before = await observeMutationIndex(workspace, config, signal);
          const { snapshot, dirtyOverlayId } = await withStore(
            workspace,
            async (store) => {
              const generation = await readPublication(
                store,
                generationId,
                remainingGraphLoadMilliseconds(loadOptions) ??
                  budget.maxMilliseconds,
              );
              signal?.throwIfAborted();
              if (!generation) throw generationUnavailable();
              const dirtyOverlayId = await authorizeGraphPublication(
                store,
                workspace,
                generation,
                loadOptions,
              );
              signal?.throwIfAborted();
              const snapshot = await loadGraphGeneration(
                store,
                workspace,
                generation,
                loadOptions,
              );
              return { snapshot, dirtyOverlayId };
            },
            "historical",
          );
          const after = await observeMutationIndex(workspace, config, signal);
          const result = commonResult(
            {
              ...workspace,
              dirtyOverlayId,
              selectedRevision: {
                ...workspace.selectedRevision,
                revisionId: snapshot.scope.revisionId,
              },
            },
            snapshot.scope.generationId,
            snapshot.scope.workspaceId,
          );
          const stale =
            before.pending ||
            after.pending ||
            before.epoch !== after.epoch ||
            (workspace.selectedRevision.selector.kind === "working" &&
              (snapshot.scope.revisionId !==
                workspace.selectedRevision.revisionId ||
                dirtyOverlayId !== workspace.dirtyOverlayId));
          return {
            ...result,
            snapshot,
            freshness: stale
              ? { ...result.freshness, stale: true }
              : result.freshness,
          };
        });
      const loads = [
        load(base, input.base.generationId),
        load(target, input.target.generationId, targetConfig),
      ] as const;
      const [
        { snapshot: from, ...baseResult },
        { snapshot: to, ...targetResult },
      ] = await Promise.all(loads).catch(async (error: unknown) => {
        // Finish both readers' cleanup before releasing the request context.
        await Promise.allSettled(loads);
        throw error;
      });
      const comparableTarget =
        base.repositoryId === target.repositoryId
          ? to
          : {
              ...to,
              scope: { ...to.scope, repositoryId: base.repositoryId },
            };
      return {
        base: baseResult,
        federation:
          base.repositoryId === target.repositoryId
            ? null
            : {
                repositories: [base.repositoryId, target.repositoryId],
              },
        result: diffRevisionGraphs(from, comparableTarget, {
          cursor: input.cursor,
          exhaustedReasons: [...execution.state.exhaustedReasons],
          pageSize: input.pageSize,
        }),
        target: targetResult,
      };
    },
    async graphExplain(input, workspace, signal) {
      return withGraphRead(
        input,
        workspace,
        signal,
        () => ({
          direction: "both",
          maxDepth: 0,
          nodeIds: [input.nodeId],
        }),
        (execution, snapshot, budget) => {
          const reasons = execution.state.exhaustedReasons;
          const expired = (): boolean => {
            if (performance.now() < execution.context.deadline) return false;
            reasons.add("milliseconds");
            return true;
          };
          let node: GraphSnapshot["nodes"][number] | undefined;
          for (const candidate of snapshot.nodes) {
            if (expired()) break;
            if (candidate.nodeId === input.nodeId) {
              node = candidate;
              break;
            }
          }
          if (!node && reasons.size === 0)
            throw Object.assign(new Error("Graph node was not found"), {
              code: "graph_node_not_found",
              retryable: false,
            });
          let serializedBytes = 0;
          let returnedNode: GraphSnapshot["nodes"][number] | null = null;
          if (node && !expired()) {
            const size = Buffer.byteLength(JSON.stringify(node));
            if (size <= budget.maxBytes) {
              serializedBytes = size;
              returnedNode = node;
            } else {
              reasons.add("bytes");
            }
          }
          const relatedEdges: GraphSnapshot["edges"] = [];
          for (const edge of snapshot.edges) {
            if (expired()) break;
            if (
              edge.sourceNodeId === input.nodeId ||
              edge.targetNodeId === input.nodeId
            )
              relatedEdges.push(edge);
          }
          if (
            !reasons.has("milliseconds") &&
            input.cursor > relatedEdges.length
          )
            throw Object.assign(
              new Error("Graph explanation cursor is invalid"),
              {
                code: "invalid_graph_cursor",
                retryable: false,
              },
            );
          const evidenceByEdge = new Map<
            string,
            Array<GraphSnapshot["evidence"][number]>
          >();
          for (const item of snapshot.evidence) {
            if (expired()) break;
            const values = evidenceByEdge.get(item.edgeId) ?? [];
            values.push(item);
            evidenceByEdge.set(item.edgeId, values);
          }
          const relationships: GraphSnapshot["edges"] = [];
          const evidence: GraphSnapshot["evidence"] = [];
          const limit = Math.min(
            input.pageSize,
            budget.pageSize,
            budget.maxEdges,
          );
          let next = input.cursor;
          while (
            returnedNode &&
            next < relatedEdges.length &&
            relationships.length < limit &&
            !expired()
          ) {
            const edge = relatedEdges[next];
            if (!edge) break;
            const edgeEvidence = evidenceByEdge.get(edge.edgeId) ?? [];
            let size = Buffer.byteLength(JSON.stringify(edge));
            for (const item of edgeEvidence) {
              if (expired()) break;
              size += Buffer.byteLength(JSON.stringify(item));
            }
            if (reasons.has("milliseconds")) break;
            if (serializedBytes + size > budget.maxBytes) {
              reasons.add("bytes");
              break;
            }
            serializedBytes += size;
            relationships.push(edge);
            evidence.push(...edgeEvidence);
            next++;
          }
          expired();
          const resumable =
            next < relatedEdges.length &&
            !reasons.has("bytes") &&
            !reasons.has("milliseconds") &&
            relationships.length > 0;
          if (resumable) reasons.add("page");
          const exhaustive = reasons.size === 0;
          const page = {
            cursor: resumable ? next : null,
            exhaustive,
            truncated: !exhaustive,
          };
          return {
            ...commonResult(
              workspace,
              snapshot.scope.generationId,
              snapshot.scope.workspaceId,
            ),
            coverage: {
              evaluatedEdges: next,
              exhaustedReasons: [...reasons].sort(),
              exhaustive,
              serializedBytes,
              totalEdges: relatedEdges.length,
              truncated: !exhaustive,
            },
            evidence,
            node: returnedNode,
            page,
            relationships,
          };
        },
      );
    },
    async graphPath(input, workspace, signal) {
      return withGraphRead(
        input,
        workspace,
        signal,
        (budget) => ({
          direction: input.direction,
          edgeKinds: input.edgeKinds,
          maxDepth: budget.maxDepth,
          nodeIds: [input.sourceNodeId, input.targetNodeId],
          resolutionStatuses: input.resolutionStatuses,
        }),
        (execution, snapshot, budget) => {
          const result = shortestPath(
            {
              budget,
              direction: input.direction,
              edgeKinds: input.edgeKinds,
              resolutionStatuses: input.resolutionStatuses,
              snapshot: algorithmSnapshot(snapshot),
              sourceNodeId: input.sourceNodeId,
              targetNodeId: input.targetNodeId,
            },
            execution.context,
          );
          return {
            ...commonResult(
              workspace,
              snapshot.scope.generationId,
              snapshot.scope.workspaceId,
            ),
            result,
          };
        },
      );
    },
    async graphQuery(input, workspace, signal) {
      const components = input.operation === "components";
      return withGraphRead(
        input,
        workspace,
        signal,
        (budget) => ({
          direction: components ? "both" : input.direction,
          edgeKinds: input.edgeKinds,
          maxDepth: budget.maxDepth,
          nodeIds: components ? undefined : input.startNodeIds,
          resolutionStatuses: input.resolutionStatuses,
        }),
        (execution, snapshot, budget) => {
          const request = {
            budget,
            cursor: input.cursor,
            edgeKinds: input.edgeKinds,
            resolutionStatuses: input.resolutionStatuses,
            snapshot: algorithmSnapshot(snapshot),
          };
          const result = components
            ? stronglyConnectedComponents(request, undefined, execution.context)
            : input.operation === "impact"
              ? expandImpact(
                  {
                    ...request,
                    direction: input.direction,
                    startNodeIds: input.startNodeIds,
                  },
                  undefined,
                  execution.context,
                )
              : traverseGraph(
                  {
                    ...request,
                    direction: input.direction,
                    startNodeIds: input.startNodeIds,
                  },
                  undefined,
                  execution.context,
                );
          return {
            ...commonResult(
              workspace,
              snapshot.scope.generationId,
              snapshot.scope.workspaceId,
            ),
            result,
          };
        },
      );
    },
    async index(input, workspace, signal) {
      if (input.action === "build" || input.action === "refresh") {
        const [runtime, { refreshMutationIntelligence }] = await Promise.all([
          indexRuntime(),
          import("../intelligence/mutation/freshness.ts"),
        ]);
        const result = await withDeferredIndexPublication(
          workspace,
          (finalize) =>
            withStore(workspace, (store) =>
              runtime.runIndexOperation(workspace, (resources) =>
                refreshMutationIntelligence({
                  allowReadOnlySource: true,
                  finalize,
                  analyze: resources.analyze,
                  embedding: resources.embedding,
                  parse: resources.parse,
                  parserSlots: resources.parserSlots,
                  signal,
                  store,
                  supports: resources.supports,
                  workspace,
                }),
              ),
            ),
          signal,
        );
        return {
          ...commonResult(workspace, result.generationId),
          action: input.action,
          result,
        };
      }
      if (input.action === "status")
        return readIndexStatus(workspace, input, signal);
      return withFreshStore(
        workspace,
        async (store, expected) => {
          if (input.action === "collect") {
            const result = await store.collect(input.collection);
            return {
              ...commonResult(
                workspace,
                (await store.latestGeneration(workspace.workspaceId))
                  ?.generationId ?? null,
              ),
              action: input.action,
              result,
            };
          }
          const verification = await store.verifyLatestGeneration(
            workspace.workspaceId,
            workspace.selectedRevision.revisionId,
          );
          assertPublishedMutationGeneration(
            expected,
            verification.generation.generationId,
          );
          return {
            ...commonResult(workspace, verification.generation.generationId),
            action: input.action,
            coverage: {
              artifactReferences: verification.artifactReferences,
              checkedTables: verification.checkedTables,
              exhaustive: verification.exhaustive,
              truncated: false,
            },
            verified: true,
          };
        },
        input.action === "verify" ? "read-only" : "read-write",
      );
    },
    indexStatus: readIndexStatus,
    async retrieve(input, workspace, signal) {
      return withIndexRead(
        workspace,
        {
          strictRead: input.strictRead,
          timeoutMs: input.budget?.timeoutMs ?? 5_000,
          signal,
        },
        (observation, remaining) =>
          withStore(
            workspace,
            async (store) => {
              const generation = await readIndexGeneration(
                store,
                workspace,
                observation,
                remaining,
                signal,
              );
              assertPublishedMutationGeneration(
                observation.generationId,
                generation?.generationId,
              );
              if (!generation) throw new Error("generation_unavailable");
              const reader = await store.pinGeneration(
                generation,
                "mcp-retrieve-tool",
              );
              try {
                const indexedWorkspace = {
                  ...workspace,
                  workspaceId: generation.workspaceId,
                };
                const graph = await new LanceGraphRepository(store).load(
                  reader,
                  {
                    generationId: generation.generationId,
                    repositoryId: workspace.repositoryId,
                    revisionId: workspace.selectedRevision.revisionId,
                    workspaceId: indexedWorkspace.workspaceId,
                  },
                  indexedWorkspace,
                );
                const semantic =
                  input.semantic ??
                  (await currentConfig()).intelligence.retrieval.semantic;
                let query:
                  | Awaited<ReturnType<IntelligenceRuntime["queryVector"]>>
                  | undefined;
                if (semantic) {
                  try {
                    query = await (
                      await indexRuntime()
                    ).queryVector(input.query, semantic, workspace);
                  } catch {
                    // Retrieval can still return lexical and graph evidence.
                  }
                }
                const { retrieve } =
                  await import("../intelligence/retrieval/query.ts");
                return await retrieve(
                  store,
                  reader,
                  {
                    ...withoutWorkspaceId(input),
                    ...(remaining === undefined
                      ? {}
                      : {
                          budget: RetrievalBudgetSchema.parse({
                            ...input.budget,
                            timeoutMs: remaining,
                          }),
                        }),
                    scope: graph.scope,
                    semantic,
                  },
                  {
                    graph,
                    model: query?.config,
                    queryVector: query?.vector,
                    workspace: indexedWorkspace,
                  },
                );
              } finally {
                await reader.close();
              }
            },
            observation.generationId
              ? "read-pinned"
              : workspace.selectedRevision.selector.kind === "commit"
                ? "historical"
                : "read-write",
          ),
      );
    },
  };
}

function register(
  server: McpServer,
  execute: ConfiguredExecution,
  _service: IntelligenceToolService,
  name: string,
  title: string,
  description: string,
  schema: z.ZodType,
  outputSchema: z.ZodType,
  operation: (
    input: never,
    workspace: WorkspaceHandle,
    signal?: AbortSignal,
  ) => Promise<unknown>,
  readOnly: boolean,
): void {
  server.registerTool(
    name,
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: readOnly,
      },
      description,
      inputSchema: schema,
      outputSchema,
      title,
    },
    async (input, context) => {
      try {
        return toolSuccess(
          await execute(
            input,
            (signal) =>
              operation(
                input as never,
                workspaceFor((input as { workspaceId: string }).workspaceId),
                signal,
              ),
            context,
            name,
          ),
        );
      } catch (error) {
        return toolFailure(error);
      }
    },
  );
}

export default function registerIntelligenceTools(
  server: McpServer,
  execute: ConfiguredExecution,
  service?: IntelligenceToolService,
): void {
  const ownsService = service === undefined;
  service ??= createIntelligenceToolService({
    allowEmbeddingDownload: false,
  });
  if (ownsService) {
    const closeServer = server.close.bind(server);
    let closePromise: Promise<void> | undefined;
    server.close = () => {
      closePromise ??= (async () => {
        try {
          await closeServer();
        } finally {
          await service.close?.();
        }
      })();
      return closePromise;
    };
  }

  register(
    server,
    execute,
    service,
    "graph_query",
    "Query Intelligence Graph",
    "Traverses/impacts/components in selected generation. May serve stale; strictRead waits for refresh.",
    GraphQueryInputSchema,
    IntelligenceOutputSchemas.graphQuery,
    service.graphQuery.bind(service),
    true,
  );
  register(
    server,
    execute,
    service,
    "graph_path",
    "Find Intelligence Graph Path",
    "Bounded shortest path w/ evidence. May serve stale; strictRead waits for refresh.",
    GraphPathInputSchema,
    IntelligenceOutputSchemas.graphPath,
    service.graphPath.bind(service),
    true,
  );
  register(
    server,
    execute,
    service,
    "graph_explain",
    "Explain Intelligence Graph Node",
    "One graph node + paginated relationships/evidence. May serve stale; strictRead waits.",
    GraphExplainInputSchema,
    IntelligenceOutputSchemas.graphExplain,
    service.graphExplain.bind(service),
    true,
  );
  server.registerTool(
    "graph_diff",
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description:
        "Compares two selected generations; cross-repo needs federation.",
      inputSchema: GraphDiffInputSchema,
      outputSchema: IntelligenceOutputSchemas.graphDiff,
      title: "Diff Intelligence Graphs",
    },
    async (input, context) => {
      try {
        const target =
          input.target.workspaceId === input.base.workspaceId
            ? undefined
            : await execute(
                input.target,
                async () => ({
                  workspace: workspaceFor(input.target.workspaceId),
                  config: await currentConfig(),
                }),
                context,
                "graph_diff",
              );
        return toolSuccess(
          await execute(
            input.base,
            (signal) => {
              const base = workspaceFor(input.base.workspaceId);
              return service.graphDiff(
                input,
                base,
                target?.workspace ?? base,
                signal,
                target?.config,
              );
            },
            context,
            "graph_diff",
          ),
        );
      } catch (error) {
        return toolFailure(error);
      }
    },
  );
  register(
    server,
    execute,
    service,
    "retrieve",
    "Retrieve Intelligence Context",
    "Ranks exact/lexical/semantic/graph evidence in budgets. May serve stale; strictRead waits.",
    RetrieveInputSchema,
    IntelligenceOutputSchemas.retrieve,
    service.retrieve.bind(service),
    true,
  );
  server.registerTool(
    "generate",
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
        readOnlyHint: true,
      },
      description:
        "Cited answer from supplied revision-scoped evidence. May serve stale; strictRead waits.",
      inputSchema: GenerateInputSchema,
      outputSchema: IntelligenceOutputSchemas.generate,
      title: "Generate Cited Intelligence Answer",
    },
    async (input, context) => {
      try {
        return toolSuccess(
          await execute(
            input,
            (signal) =>
              service.generate(
                input,
                workspaceFor(input.workspaceId),
                execute.generationDependencies,
                signal,
              ),
            context,
            "generate",
          ),
        );
      } catch (error) {
        return toolFailure(error);
      }
    },
  );
  register(
    server,
    execute,
    service,
    "index",
    "Manage Intelligence Index",
    "Builds/refreshes/verifies/collects/inspects LanceDB index.",
    IndexInputSchema,
    IntelligenceOutputSchemas.index,
    service.index.bind(service),
    false,
  );
  register(
    server,
    execute,
    service,
    "index_status",
    "Inspect Intelligence Index",
    "Index freshness/coverage/storage/generation for workspace. May serve stale; strictRead waits.",
    IndexStatusInputSchema,
    IntelligenceOutputSchemas.indexStatus,
    (input, workspace, signal) => service.indexStatus(workspace, input, signal),
    true,
  );
}
