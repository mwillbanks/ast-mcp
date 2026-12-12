import { randomUUID } from "node:crypto";

import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import {
  boundedFileBatch,
  chattrSchema,
  toolFailure,
  toolOutputSchema,
  toolSuccess,
} from "../helpers/mcp-schema";
import {
  RevisionSelectorSchema,
  WorkspaceIdSchema,
} from "../intelligence/contracts/index.ts";
import {
  beginMutation,
  completeMutation,
  failMutation,
  mutationOperationId,
  recordMutationCommit,
  recordMutationRollback,
  withLanceMutationLifecycle,
} from "../intelligence/mutation/index.ts";
import { currentWorkspace } from "../intelligence/workspace/context.ts";
import {
  applyFileChattr,
  type FileChattr,
  publishesSharedFileAttributes,
  readFileChattrSnapshot,
  FileChattrSnapshots,
} from "../runtime/attributes";
import { resultPathFor, workspaceIdForResult } from "../runtime/display-path";
import { deleteFilesSafely } from "../runtime/file-delete";
import { renameFilesSafely } from "../runtime/file-rename";
import { withFileLocks } from "../runtime/locks";
import { resolveWritablePath } from "../runtime/paths";
import { requireExpectedHash, verifyExpectedHash } from "../runtime/policy";
import {
  type ConfiguredExecution,
  executeFileMutation,
  localExecution,
} from "./configured";

const chattr = chattrSchema;

const failure = toolFailure;
const workspaceRequestFields = {
  revision: RevisionSelectorSchema.optional(),
  workspaceId: WorkspaceIdSchema.optional(),
};

export default function registerLifecycleTools(
  server: McpServer,
  execute: ConfiguredExecution = localExecution,
) {
  server.registerTool(
    "file_chattr",
    {
      annotations: {
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: false,
      },
      description:
        "Applies guarded attributes through verified file handles to 1–50 files under deterministic locks; cancellation and incomplete rollback return structured failures.",
      inputSchema: boundedFileBatch(
        z.object({
          chattr,
          expectedSha256: z.string().length(64).optional(),
        }),
        "file_chattr requires between 1 and 50 files",
      ).extend(workspaceRequestFields),
      outputSchema: toolOutputSchema,
      title: "Change File Attributes Safely",
    },
    async ({ files: requests, revision, workspaceId }, context) => {
      try {
        return toolSuccess(
          await execute(
            { files: requests, revision, workspaceId },
            (signal) =>
              withLanceMutationLifecycle(
                async () => {
                  signal?.throwIfAborted();
                  const echoedWorkspaceId = workspaceIdForResult();
                  const entries = await Promise.all(
                    Object.entries(requests).map(
                      async ([inputPath, request]) => ({
                        filePath: await resolveWritablePath(inputPath),
                        request,
                      }),
                    ),
                  );
                  const seenTargets = new Set<string>();
                  for (const { filePath } of entries) {
                    if (seenTargets.has(filePath))
                      throw Object.assign(
                        new Error(
                          `file_chattr target appears more than once: ${filePath}`,
                        ),
                        { code: "duplicate_target", retryable: false },
                      );
                    seenTargets.add(filePath);
                  }
                  const files: Record<string, unknown> = {};
                  await withFileLocks(
                    entries.map(({ filePath }) => filePath),
                    async (leases) => {
                      const fence = async (): Promise<void> => {
                        await Promise.all(leases.map((lease) => lease.fence()));
                      };
                      await using snapshots = new FileChattrSnapshots();
                      for (const { filePath, request } of entries) {
                        await requireExpectedHash(
                          request.expectedSha256,
                          "file_chattr",
                        );
                        const captured = await readFileChattrSnapshot(
                          filePath,
                          signal,
                        );
                        snapshots.set(filePath, captured);
                        const actual = captured.sha256;
                        if (request.expectedSha256)
                          verifyExpectedHash(request.expectedSha256, actual);
                      }
                      const workspace = currentWorkspace() ?? null;
                      const plan = entries.map(({ filePath }) => {
                        const snapshot = snapshots.get(filePath);
                        if (!snapshot)
                          throw new Error("mutation_source_snapshot_missing");
                        return {
                          candidateSha256: snapshot.sha256,
                          filePath,
                          sourceContentBase64: null,
                          sourceBlob: snapshot.sourceBlob,
                          sourceGid:
                            process.platform === "win32"
                              ? null
                              : snapshot.attributes.chown.gid,
                          sourceMode:
                            process.platform === "win32"
                              ? null
                              : snapshot.attributes.chmod,
                          sourceSha256: snapshot.sha256,
                          sourceUid:
                            process.platform === "win32"
                              ? null
                              : snapshot.attributes.chown.uid,
                        };
                      });
                      const operationId = workspace
                        ? mutationOperationId({
                            files: plan,
                            nonce: randomUUID(),
                            storageDomainId: workspace.storageDomain.domainId,
                            workspaceId: workspace.workspaceId,
                          })
                        : randomUUID();
                      snapshots.disposable = false;
                      await beginMutation({
                        files: plan,
                        operationId,
                        tool: "file_chattr",
                        workspace,
                      });
                      const applied: string[] = [];
                      try {
                        await snapshots.verify(signal);
                        for (const { filePath, request } of entries) {
                          signal?.throwIfAborted();
                          const snapshot = snapshots.get(filePath);
                          if (!snapshot)
                            throw new Error("mutation_source_snapshot_missing");
                          await recordMutationCommit(operationId, {
                            filePath,
                            sha256: snapshot.sha256,
                          });
                          files[resultPathFor(filePath)] = {
                            chattr: await applyFileChattr(
                              filePath,
                              request.chattr as FileChattr,
                              fence,
                              {
                                ...snapshot,
                                signal,
                                beforeMutation: () => {
                                  if (!applied.includes(filePath))
                                    applied.push(filePath);
                                },
                              },
                            ),
                          };
                        }
                        await completeMutation(
                          operationId,
                          entries.map(({ filePath }) => {
                            const snapshot = snapshots.get(filePath);
                            if (!snapshot)
                              throw new Error(
                                "mutation_source_snapshot_missing",
                              );
                            return { filePath, sha256: snapshot.sha256 };
                          }),
                        );
                        snapshots.disposable = true;
                      } catch (error) {
                        await failMutation(operationId, error).catch(
                          () => undefined,
                        );
                        const rollbackErrors: unknown[] = [];
                        for (const filePath of applied.reverse())
                          try {
                            await applyFileChattr(
                              filePath,
                              process.platform === "win32"
                                ? {
                                    chmod:
                                      snapshots.get(filePath)?.attributes.chmod,
                                  }
                                : snapshots.get(filePath)?.attributes,
                              fence,
                              snapshots.get(filePath)!,
                            );
                          } catch (rollbackError) {
                            rollbackErrors.push(
                              Object.assign(
                                new Error("Attribute rollback failed", {
                                  cause: rollbackError,
                                }),
                                { details: { affectedPaths: [filePath] } },
                              ),
                            );
                          }
                        if (rollbackErrors.length > 0)
                          throw Object.assign(
                            new AggregateError(
                              [error, ...rollbackErrors],
                              "file_chattr failed and rollback was incomplete",
                            ),
                            { details: { affectedPaths: applied } },
                          );
                        await recordMutationRollback(operationId);
                        snapshots.disposable = true;
                        throw error;
                      }
                    },
                    {
                      requireSharedCoordination: entries.some(({ request }) =>
                        publishesSharedFileAttributes(request.chattr),
                      ),
                      signal,
                    },
                  );
                  return {
                    files,
                    ...(echoedWorkspaceId
                      ? { workspaceId: echoedWorkspaceId }
                      : {}),
                  };
                },
                { signal },
              ),
            context,
            "file_chattr",
          ),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "file_delete",
    {
      annotations: {
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
        readOnlyHint: false,
      },
      description:
        "Deletes 1–50 files after one reference inventory per root and removes only authorized empty ancestors. A fresh expectedSha256 is required by default; safety.require_hash=false makes it optional, but supplied hashes remain enforced.",
      inputSchema: boundedFileBatch(
        z.object({
          expectedSha256: z.string().length(64).optional(),
          forceReferences: z.boolean().optional(),
        }),
        "file_delete requires between 1 and 50 files",
      ).extend(workspaceRequestFields),
      outputSchema: toolOutputSchema,
      title: "Delete Files Safely",
    },
    ({ files, revision, workspaceId }, context) =>
      executeFileMutation(
        execute,
        { files, revision, workspaceId },
        async (signal) => {
          const echoedWorkspaceId = workspaceIdForResult();
          const result = await deleteFilesSafely(files, signal);
          return echoedWorkspaceId
            ? { ...result, workspaceId: echoedWorkspaceId }
            : result;
        },
        context,
        "file_delete",
      ),
  );
  server.registerTool(
    "file_rename",
    {
      annotations: {
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
        readOnlyHint: false,
      },
      description:
        "Renames 1–50 files without replacement and creates authorized missing destination parents without marker files. A fresh expectedSha256 is required by default; safety.require_hash=false makes it optional, but supplied hashes remain enforced.",
      inputSchema: boundedFileBatch(
        z.object({
          destination: z.string().min(1),
          expectedSha256: z.string().length(64).optional(),
        }),
        "file_rename requires between 1 and 50 files",
      ).extend(workspaceRequestFields),
      outputSchema: toolOutputSchema,
      title: "Rename Files Safely",
    },
    ({ files, revision, workspaceId }, context) =>
      executeFileMutation(
        execute,
        { files, revision, workspaceId },
        async (signal) => {
          const echoedWorkspaceId = workspaceIdForResult();
          const result = await renameFilesSafely(files, signal);
          return echoedWorkspaceId
            ? { ...result, workspaceId: echoedWorkspaceId }
            : result;
        },
        context,
        "file_rename",
      ),
  );
}
