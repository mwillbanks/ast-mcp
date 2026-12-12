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
import { withLanceMutationLifecycle } from "../intelligence/mutation/index.ts";
import {
  patchFiles,
  tryPatchWithoutAdmission,
  writeFilesSafely,
} from "../patch/engine";
import {
  FILE_READ_MAX_BATCH,
  FILE_READ_MAX_BYTES,
  FILE_READ_MAX_LINES,
  hashFilesSafely,
  inspectWorkspaceFileCapabilitiesSafely,
  readFilesSafely,
} from "../runtime/file-read";
import { sqlAssistanceOptionsSchema } from "../runtime/sql-options-schema";
import {
  type ConfiguredExecution,
  executeFileMutation,
  localExecution,
} from "./configured";

const failure = toolFailure;
export default function registerFileTools(
  server: McpServer,
  execute: ConfiguredExecution = localExecution,
) {
  const lineRange = z
    .tuple([z.number().int().nonnegative(), z.number().int().positive()])
    .describe("Zero-based, end-exclusive [start, end] line range");
  const readTarget = z
    .object({
      filePath: z.string(),
      includeCapabilities: z.boolean().optional(),
      language: z.string().min(1).optional(),
      lines: lineRange.optional(),
      match: z
        .object({
          pattern: z.string().min(1),
          regex: z.boolean().optional(),
          caseSensitive: z.boolean().optional(),
          contextLines: z
            .number()
            .int()
            .nonnegative()
            .max(FILE_READ_MAX_LINES)
            .optional(),
          maxMatches: z.number().int().positive().optional(),
        })
        .strict()
        .optional(),
      maxBytes: z.number().int().positive().max(FILE_READ_MAX_BYTES).optional(),
      mode: z.enum(["auto", "ast", "text"]).optional(),
      range: z
        .object({
          end: z.number().int().positive(),
          start: z.number().int().nonnegative(),
        })
        .strict()
        .optional(),
      selectors: z.array(z.string()).min(1).max(100).optional(),
      symbols: z.array(z.string().min(1)).max(100).optional(),
    })
    .strict()
    .refine(
      (value) => !(value.lines && value.range),
      "Use either range or lines, not both",
    )
    .refine(
      (value) => !(value.selectors && value.symbols),
      "Use selectors for structured documents or symbols for source files, not both",
    )
    .refine(
      (value) => !(value.match && (value.selectors || value.symbols)),
      "match-lines reads cannot be combined with selectors or symbols",
    )
    .refine(
      (value) => !(value.match && value.mode === "ast"),
      "match-lines reads are text reads; omit mode or use mode:'text'",
    )
    .transform(({ range, ...value }) => ({
      ...value,
      lines:
        value.lines ??
        (range ? ([range.start, range.end] as [number, number]) : undefined),
    }));
  const aiderBlock = z.object({
    replace: z.string(),
    search: z.string(),
  });
  const astRule = z.object({
    expectedMatches: z.number().int().positive().optional(),
    fix: z.string(),
    pattern: z.string().min(1),
  });
  const chattr = chattrSchema;
  const writeTarget = z.object({
    chattr: chattr.optional(),
    content: z.string(),
    expectedSha256: z.string().length(64).optional(),
  });
  const workspaceRequestFields = {
    revision: RevisionSelectorSchema.optional(),
    workspaceId: WorkspaceIdSchema.optional(),
  };

  server.registerTool(
    "file_read",
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description: `Reads files using an agent-selected auto, ast, or text mode. AST mode returns a source map/requested symbols or RFC 6901-selected structured-document values; text mode returns a bounded slice. With match, returns matching lines and each hit's line/column; match reads are text reads, so omit mode or use mode:'text'. Each result includes a streaming whole-file SHA-256; capabilities are included only when includeCapabilities is true. Text slices default to lines [0, 100] and are capped at ${FILE_READ_MAX_LINES} lines and ${FILE_READ_MAX_BYTES} bytes. Returns one settled outcome per request in request order ({status:'fulfilled',value} or {status:'rejected',error:{message,code?,retryable?,details?,suggestedNextCall?}}): one bad file never loses sibling reads. If every item rejects, the call itself errors with the first item's error. Abort rejects the whole call.`,
      inputSchema: z
        .object({
          files: z.array(readTarget).min(1).max(FILE_READ_MAX_BATCH),
          ...workspaceRequestFields,
        })
        .strict(),
      outputSchema: toolOutputSchema,
      title: "Read Files as AST or Text",
    },
    async ({ files, revision, workspaceId }, context) => {
      try {
        return toolSuccess({
          files: await execute(
            { files, revision, workspaceId },
            (signal) => readFilesSafely(files, { signal }),
            context,
            "file_read",
          ),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "file_capabilities",
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description:
        "Reports the intrinsic and effective AST/text read, AST/Aider patch, and AST search capabilities for each file. Returns one settled outcome per path in request order; a missing or unreadable path rejects only its own entry. If every item rejects, the call itself errors with the first item's error.",
      inputSchema: z
        .object({
          filePaths: z.array(z.string()).min(1).max(FILE_READ_MAX_BATCH),
          ...workspaceRequestFields,
        })
        .strict(),
      outputSchema: toolOutputSchema,
      title: "Inspect File Capabilities",
    },
    async ({ filePaths, revision, workspaceId }, context) => {
      try {
        return toolSuccess({
          files: await execute(
            { filePaths, revision, workspaceId },
            (signal) =>
              inspectWorkspaceFileCapabilitiesSafely(filePaths, { signal }),
            context,
            "file_capabilities",
          ),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "file_hash",
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description: `Batches streaming whole-file SHA-256 calculations without loading file contents into memory. Use this for fresh patch hashes, including AST-capable files. Accepts up to ${FILE_READ_MAX_BATCH} paths. Returns one settled outcome per path in request order; a missing or unreadable path rejects only its own entry. If every item rejects, the call itself errors with the first item's error.`,
      inputSchema: z
        .object({
          filePaths: z.array(z.string()).min(1).max(FILE_READ_MAX_BATCH),
          ...workspaceRequestFields,
        })
        .strict(),
      outputSchema: toolOutputSchema,
      title: "Hash Files Without Reading Content",
    },
    async ({ filePaths, revision, workspaceId }, context) => {
      try {
        return toolSuccess({
          files: await execute(
            { filePaths, revision, workspaceId },
            (signal) => hashFilesSafely(filePaths, { signal }),
            context,
            "file_hash",
          ),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "file_write",
    {
      annotations: {
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: false,
      },
      description:
        "Creates or replaces 1–50 files and creates authorized missing parents without marker files. Existing files require a fresh expectedSha256 by default; safety.require_hash=false makes it optional, but any supplied hash is still verified.",
      inputSchema: boundedFileBatch(
        writeTarget,
        "file_write requires between 1 and 50 files",
      ).extend(workspaceRequestFields),
      outputSchema: toolOutputSchema,
      title: "Write Files Safely",
    },
    ({ files, revision, workspaceId }, context) =>
      executeFileMutation(
        execute,
        { files, revision, workspaceId },
        (signal) => writeFilesSafely(files, { signal }),
        context,
        "file_write",
      ),
  );

  server.registerTool(
    "file_patch",
    {
      annotations: {
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
        readOnlyHint: false,
      },
      description:
        "Patches multiple files in one declared files batch. Each value contains a patchStrategy, ordered aiderBlocks or astRules, and optional preview mode. Every result, including a receipt commit, reports changedLines counts; set diff=true to also return a unified diff. A fresh expectedSha256 is required by default; safety.require_hash=false makes it optional, but supplied hashes remain enforced. Preview applies the strategy without formatting or committing; formatting runs only at commit, including previewReceipt commit. Receipts are reserved across the batch and consumed after mutation completion; confirmed no-change or verified rollback permits retry until expiry, while changed source or uncertain recovery requires a new preview.",
      inputSchema: boundedFileBatch(
        z
          .object({
            aiderBlocks: z
              .array(aiderBlock)
              .max(FILE_READ_MAX_BATCH)
              .optional(),
            astRules: z.array(astRule).max(FILE_READ_MAX_BATCH).optional(),
            chattr: chattr.optional(),
            diff: z.boolean().optional(),
            expectedSha256: z.string().length(64).optional(),
            patchStrategy: z.enum(["ast", "aider_block"]).optional(),
            preview: z.boolean().optional(),
            previewReceipt: z.string().uuid().optional(),
            sql: sqlAssistanceOptionsSchema.optional(),
          })
          .strict()
          .superRefine((value, context) => {
            if (
              value.previewReceipt &&
              (value.patchStrategy ||
                value.aiderBlocks ||
                value.astRules ||
                value.preview)
            )
              context.addIssue({
                code: "custom",
                message:
                  "previewReceipt commit cannot include patch operations",
              });
            if (!value.previewReceipt && !value.patchStrategy)
              context.addIssue({
                code: "custom",
                message:
                  "patchStrategy is required unless previewReceipt is supplied",
              });
          }),
        "file_patch requires between 1 and 50 files",
      ).extend(workspaceRequestFields),
      outputSchema: toolOutputSchema,
      title: "Patch Files Through the Enforced State Machine",
    },
    async ({ files, revision, workspaceId }, context) => {
      const preview = Object.values(files).every(
        (file) => file.preview === true,
      );
      try {
        return toolSuccess(
          await execute(
            { files, revision, workspaceId },
            async (signal) => {
              const patch = () => patchFiles(files, { signal });
              return (
                (await tryPatchWithoutAdmission(files, signal, patch)) ??
                withLanceMutationLifecycle(patch, { signal, preview })
              );
            },
            context,
            "file_patch",
          ),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );
}
