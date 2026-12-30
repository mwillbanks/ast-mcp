import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { currentConfig } from "../config";
import { configRegistry } from "../config/registry";
import { cliSchema } from "../config/schema-common";
import { patchStrategiesSchema, safetyCoreFields } from "../config/v2-schema";
import {
  toolFailure,
  toolOutputSchema,
  toolSuccess,
} from "../helpers/mcp-schema";
import {
  RevisionSelectorSchema,
  WorkspaceIdSchema,
} from "../intelligence/contracts/index.ts";
import {
  currentWorkspace,
  publicWorkspace,
} from "../intelligence/workspace/context.ts";
import { applyConfigCore, applyConfigPaths } from "../runtime/config-write";
import {
  DOCUMENT_RESULT_MAX_BYTES,
  parseStructuredDocument,
  projectSelections,
  selectDocumentValue,
} from "../runtime/document-inspection";
import { readWorkspaceRevisionBytes } from "../runtime/file-read.ts";
import { sha256 } from "../runtime/hash";
import { evaluatePolicyForCheck } from "../runtime/path-policy";
import { resolveWorkspacePath } from "../runtime/paths";
import { sqlAssistanceOptionsSchema } from "../runtime/sql-options-schema";
import { type ConfiguredExecution, localExecution } from "./configured";

interface JsonLocationToken {
  end: number;
  start: number;
  text: string;
  value?: string;
}

function skipJsonTrivia(source: string, start: number): number {
  let cursor = start;
  while (cursor < source.length) {
    if (/\s/.test(source[cursor] ?? "")) {
      cursor += 1;
      continue;
    }
    if (source.startsWith("//", cursor)) {
      cursor += 2;
      while (cursor < source.length && !/[\r\n]/.test(source[cursor] ?? ""))
        cursor++;
      continue;
    }
    if (source.startsWith("/*", cursor)) {
      const close = source.indexOf("*/", cursor + 2);
      cursor = close < 0 ? source.length : close + 2;
      continue;
    }
    break;
  }
  return cursor;
}

function scanJsonString(source: string, start: number): JsonLocationToken {
  let cursor = start + 1;
  while (cursor < source.length) {
    if (source[cursor] === "\\") {
      cursor += 2;
      continue;
    }
    if (source[cursor] === '"') {
      cursor += 1;
      break;
    }
    cursor += 1;
  }
  const text = source.slice(start, cursor);
  return { end: cursor, start, text, value: JSON.parse(text) as string };
}

function nextJsonLocationToken(
  source: string,
  cursor: number,
): JsonLocationToken | undefined {
  const start = skipJsonTrivia(source, cursor);
  if (start >= source.length) return undefined;
  if (source[start] === '"') return scanJsonString(source, start);
  const punctuation = source[start] ?? "";
  if ("{}[],:".includes(punctuation))
    return { end: start + 1, start, text: punctuation };
  let end = start + 1;
  while (end < source.length && !/[\s{}[\],:/]/.test(source[end] ?? ""))
    end += 1;
  return { end, start, text: source.slice(start, end) };
}

function pointerChild(pointer: string, token: string): string {
  const encoded = token.replaceAll("~", "~0").replaceAll("/", "~1");
  return `${pointer}/${encoded}`;
}

function walkJsonObject(
  source: string,
  cursor: number,
  pointer: string,
  locations: Map<string, number | undefined>,
): number {
  while (true) {
    const key = nextJsonLocationToken(source, cursor);
    if (!key) return cursor;
    if (key.text === "}") return key.end;
    if (key.value === undefined) return key.end;
    const colon = nextJsonLocationToken(source, key.end);
    if (!colon) return key.end;
    cursor = walkJsonValue(
      source,
      colon.end,
      pointerChild(pointer, key.value),
      locations,
      key.start,
    );
    const delimiter = nextJsonLocationToken(source, cursor);
    if (!delimiter) return cursor;
    if (delimiter.text === "}") return delimiter.end;
    cursor = delimiter.end;
  }
}

function walkJsonArray(
  source: string,
  cursor: number,
  pointer: string,
  locations: Map<string, number | undefined>,
): number {
  let index = 0;
  while (true) {
    const item = nextJsonLocationToken(source, cursor);
    if (!item) return cursor;
    if (item.text === "]") return item.end;
    cursor = walkJsonValue(
      source,
      item.start,
      pointerChild(pointer, String(index)),
      locations,
    );
    const delimiter = nextJsonLocationToken(source, cursor);
    if (!delimiter) return cursor;
    if (delimiter.text === "]") return delimiter.end;
    cursor = delimiter.end;
    index += 1;
  }
}

function walkJsonValue(
  source: string,
  cursor: number,
  pointer: string,
  locations: Map<string, number | undefined>,
  location?: number,
): number {
  const token = nextJsonLocationToken(source, cursor);
  if (!token) return cursor;
  if (locations.has(pointer)) locations.set(pointer, location ?? token.start);
  if (token.text === "{")
    return walkJsonObject(source, token.end, pointer, locations);
  if (token.text === "[")
    return walkJsonArray(source, token.end, pointer, locations);
  return token.end;
}

function jsonPointerLocations(source: string, selectors: readonly string[]) {
  const locations = new Map<string, number | undefined>(
    selectors.map((pointer) => [pointer, undefined]),
  );
  walkJsonValue(source, 0, "", locations);
  return locations;
}

function sourceLocation(
  source: string,
  selector: string,
  locations?: Map<string, number | undefined>,
) {
  // Without a path-aware source map, a matching leaf can belong to another key.
  const position = locations
    ? locations.get(selector)
    : selector === ""
      ? 0
      : undefined;
  if (position === undefined) return { selector };
  let line = 1;
  let start = 0;
  for (const match of source.matchAll(/\r\n?|\n/g)) {
    if (match.index >= position) break;
    line++;
    start = match.index + match[0].length;
  }
  return { column: position - start + 1, line, selector };
}

const DOCUMENT_SOURCE_LIMIT = 1024 * 1024;

function documentTooLarge(): Error {
  return Object.assign(
    new Error("document_query source exceeds the 1 MiB limit"),
    {
      code: "document_too_large",
      retryable: false,
    },
  );
}

async function readBoundedDocument(filePath: string): Promise<Buffer> {
  const handle = await open(
    filePath,
    constants.O_RDONLY | constants.O_NONBLOCK,
  );
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile())
      throw Object.assign(new Error("document_query requires a regular file"), {
        code: "document_not_regular",
        retryable: false,
      });
    if (metadata.size > DOCUMENT_SOURCE_LIMIT) throw documentTooLarge();
    const bytes = Buffer.alloc(DOCUMENT_SOURCE_LIMIT + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    if (offset > DOCUMENT_SOURCE_LIMIT) throw documentTooLarge();
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function statusClientRoots(server: McpServer): Promise<string[]> {
  if (!server.server.getClientCapabilities()?.roots) return [];
  return (await server.server.listRoots()).roots.map((root) => root.uri);
}

function statusPayload(
  snapshot: Awaited<ReturnType<typeof configRegistry.snapshot>>,
) {
  const workspace = currentWorkspace();
  const base = {
    error: snapshot.error,
    generation: snapshot.generation,
    healthy: snapshot.healthy,
    loadedAt: snapshot.loadedAt,
    selectedWorkspace: workspace ? publicWorkspace(workspace) : null,
  };
  const config = snapshot.config;
  if (!config) return base;
  const diagnostics: Array<{
    code: string;
    message: string;
    source: string;
  }> = [];
  for (const name of config.sources.environment)
    if (name === "AST_MCP_PROJECT_ROOT" || name === "AST_MCP_ROOTS")
      diagnostics.push({
        code: "deprecated_root_environment",
        message: `${name} is deprecated; configure workspace.roots in ast-mcp.toml.`,
        source: name,
      });
  return {
    ...base,
    cli: config.cli,
    diagnostics,
    mcp: config.mcp.configuration,
    projectRoot: config.projectRoot,
    provenance: config.provenance,
    safety: config.safety,
    telemetry: config.telemetry,
    sources: config.sources,
    version: config.version,
    workspace: config.workspace,
  };
}

async function configStatus(
  server: McpServer,
  roots?: () => Promise<string[]>,
  snapshot?: () => ReturnType<typeof configRegistry.snapshot>,
) {
  try {
    if (snapshot) return toolSuccess(statusPayload(await snapshot()));
    const workspace = currentWorkspace();
    const clientRoots = await (roots ? roots() : statusClientRoots(server));
    return toolSuccess(
      statusPayload(
        await configRegistry.snapshot({
          clientRoots,
          cwd: workspace?.checkoutRoot,
          requestPaths: workspace ? [workspace.checkoutRoot] : undefined,
        }),
      ),
    );
  } catch (error) {
    return toolFailure(error);
  }
}

export default function registerConfigurationTools(
  server: McpServer,
  execute: ConfiguredExecution = localExecution,
): void {
  server.registerTool(
    "config_status",
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description:
        "Returns redacted effective config, provenance, generation, health metadata.",
      inputSchema: z
        .object({
          revision: RevisionSelectorSchema.optional(),
          workspaceId: WorkspaceIdSchema.optional(),
        })
        .strict(),
      outputSchema: toolOutputSchema,
      title: "Inspect Effective AST MCP Configuration",
    },
    async ({ revision, workspaceId }, context) => {
      try {
        return await execute(
          { revision, workspaceId },
          () =>
            configStatus(
              server,
              execute.clientRoots
                ? () => execute.clientRoots!(context)
                : undefined,
              execute.configurationSnapshot
                ? () => execute.configurationSnapshot!(context)
                : undefined,
            ),
          context,
          "config_status",
        );
      } catch (error) {
        return toolFailure(error);
      }
    },
  );

  server.registerTool(
    "policy_check",
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description:
        "Explains read/write/delete decision for paths without performing it.",
      inputSchema: z
        .object({
          checks: z
            .array(
              z
                .object({
                  operation: z.enum(["read", "write", "delete"]),
                  path: z.string().min(1),
                })
                .strict(),
            )
            .min(1)
            .max(50),
          revision: RevisionSelectorSchema.optional(),
          workspaceId: WorkspaceIdSchema.optional(),
        })
        .strict(),
      outputSchema: toolOutputSchema,
      title: "Check Path Authorization Policy",
    },
    async ({ checks, revision, workspaceId }, context) => {
      try {
        return toolSuccess(
          await execute(
            { checks, revision, workspaceId },
            async () => {
              const config = await currentConfig();
              return {
                decisions: await Promise.all(
                  checks.map(async (check) =>
                    evaluatePolicyForCheck(config, check.path, check.operation),
                  ),
                ),
              };
            },
            context,
            "policy_check",
          ),
        );
      } catch (error) {
        return toolFailure(error);
      }
    },
  );

  server.registerTool(
    "document_query",
    {
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        readOnlyHint: true,
      },
      description:
        "Reads JSON/JSONC/TOML/YAML values by RFC 6901 selectors; returns whole-file hash.",
      inputSchema: z
        .object({
          filePath: z.string().min(1),
          revision: RevisionSelectorSchema.optional(),
          selectors: z.array(z.string()).min(1).max(100),
          workspaceId: WorkspaceIdSchema.optional(),
        })
        .strict(),
      outputSchema: toolOutputSchema,
      title: "Query Structured Documents",
    },
    async ({ filePath, revision, selectors, workspaceId }, context) => {
      try {
        return toolSuccess(
          await execute(
            { filePath, revision, workspaceId },
            async (signal) => {
              const resolved = await resolveWorkspacePath(filePath);
              const historical = await readWorkspaceRevisionBytes(
                resolved,
                signal,
                DOCUMENT_SOURCE_LIMIT,
              ).catch((error) => {
                if (error?.code === "git_output_limit_exceeded")
                  throw documentTooLarge();
                throw error;
              });
              const bytes = historical
                ? Buffer.from(historical)
                : await readBoundedDocument(resolved);
              const source = bytes.toString("utf8");
              const document = parseStructuredDocument(resolved, source);
              const extension = path.extname(resolved).toLowerCase();
              const locations =
                extension === ".json" || extension === ".jsonc"
                  ? jsonPointerLocations(source, selectors)
                  : undefined;
              const values = projectSelections(
                selectors,
                (selector) => {
                  const value = selectDocumentValue(document, selector);
                  // A later duplicate ancestor can remove a previously visited key.
                  const location =
                    value === undefined
                      ? { selector }
                      : sourceLocation(source, selector, locations);
                  return { location, selector, value };
                },
                DOCUMENT_RESULT_MAX_BYTES,
              );
              return {
                filePath: resolved,
                sha256: sha256(bytes),
                values,
              };
            },
            context,
            "document_query",
          ),
        );
      } catch (error) {
        return toolFailure(error);
      }
    },
  );

  const pathPolicy = z.enum(["allow", "deny", "request"]);
  const configTarget = z.enum(["global", "project"]).optional();
  const pathRulePatch = z
    .object({
      excludes: z.array(z.string().min(1)).max(256).optional(),
      follow_symlinks: z.boolean().optional(),
      includes: z.array(z.string().min(1)).max(256).optional(),
      path: z.string().min(1).optional(),
      policies: z
        .object({
          delete: pathPolicy.optional(),
          read: pathPolicy.optional(),
          write: pathPolicy.optional(),
        })
        .strict()
        .optional(),
    })
    .strict();

  server.registerTool(
    "config_core",
    {
      annotations: {
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
        readOnlyHint: false,
      },
      description:
        "Updates grouped core ast-mcp.toml sections; no whole-file rewrite, no [[paths]]. Approval required by default (top-level error).",
      inputSchema: z
        .object({
          cli: cliSchema.optional(),
          files: z
            .object({
              patch: z
                .object({
                  aider_matchers: z
                    .array(
                      z.enum([
                        "exact",
                        "whitespace",
                        "relative-indentation",
                        "diff-match-patch",
                      ]),
                    )
                    .max(4)
                    .optional(),
                  sql: sqlAssistanceOptionsSchema.optional(),
                  strategies: patchStrategiesSchema.optional(),
                })
                .strict()
                .optional(),
              read: z
                .object({
                  modes: z
                    .array(z.enum(["ast", "text"]))
                    .max(2)
                    .optional(),
                })
                .strict()
                .optional(),
            })
            .strict()
            .optional(),
          intelligence: z
            .object({
              federation: z
                .object({ enabled: z.boolean().optional() })
                .strict()
                .optional(),
              generation: z
                .object({
                  enabled: z.boolean().optional(),
                  provider: z
                    .record(
                      z.string(),
                      z.union([z.string(), z.number(), z.boolean()]),
                    )
                    .nullable()
                    .optional(),
                })
                .strict()
                .optional(),
              retrieval: z
                .object({
                  embedding: z
                    .record(
                      z.string(),
                      z.union([z.string(), z.number(), z.boolean()]),
                    )
                    .optional(),
                  semantic: z.boolean().optional(),
                })
                .strict()
                .optional(),
              storage: z
                .object({
                  placement: z
                    .record(z.string(), z.union([z.string(), z.number()]))
                    .optional(),
                })
                .strict()
                .optional(),
            })
            .strict()
            .optional(),
          http: z
            .object({
              host: z.string().min(1).optional(),
              port: z.number().int().min(1).max(65_535).optional(),
              session_sweep_interval_ms: z.number().int().positive().optional(),
              session_timeout_ms: z.number().int().positive().optional(),
            })
            .strict()
            .optional(),
          mcp: z
            .object({
              configuration: z
                .object({
                  enabled: z.boolean().optional(),
                  require_approval: z.boolean().optional(),
                })
                .strict()
                .optional(),
            })
            .strict()
            .optional(),
          safety: z
            .object({
              ...safetyCoreFields,
              hook: z
                .object({
                  allow_tools: z.array(z.string().min(1)).max(128).optional(),
                  block_tools: z.array(z.string().min(1)).max(128).optional(),
                  enabled: z.boolean().optional(),
                })
                .strict()
                .optional(),
            })
            .strict()
            .optional(),
          telemetry: z
            .object({ enabled: z.boolean().optional() })
            .strict()
            .optional(),
          target: configTarget,
          workspace: z
            .object({
              roots: z.array(z.string().min(1)).min(1).optional(),
              worktrees: z.enum(["include", "request", "ignore"]).optional(),
            })
            .strict()
            .optional(),
        })
        .strict(),
      outputSchema: toolOutputSchema,
      title: "Update Core AST MCP Configuration",
    },
    async (args, context) => {
      try {
        return toolSuccess(
          await execute(
            args,
            () => applyConfigCore(args),
            context,
            "config_core",
          ),
        );
      } catch (error) {
        return toolFailure(error);
      }
    },
  );

  server.registerTool(
    "config_paths",
    {
      annotations: {
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
        readOnlyHint: false,
      },
      description:
        "Batch add/update/remove [[paths]] rules; core sections unchanged. Approval required by default (top-level error).",
      inputSchema: z
        .object({
          operations: z
            .array(
              z.union([
                z
                  .object({
                    op: z.literal("add"),
                    rule: pathRulePatch.extend({
                      id: z.string().min(1).max(128),
                      path: z.string().min(1),
                      policies: z
                        .object({
                          delete: pathPolicy.optional(),
                          read: pathPolicy,
                          write: pathPolicy,
                        })
                        .strict(),
                    }),
                  })
                  .strict(),
                z
                  .object({
                    id: z.string().min(1).max(128),
                    op: z.literal("update"),
                    rule: pathRulePatch,
                  })
                  .strict(),
                z
                  .object({
                    id: z.string().min(1).max(128),
                    op: z.literal("remove"),
                  })
                  .strict(),
              ]),
            )
            .min(1)
            .max(50),
          target: configTarget,
        })
        .strict(),
      outputSchema: toolOutputSchema,
      title: "Update AST MCP Path Rules",
    },
    async (args, context) => {
      try {
        return toolSuccess(
          await execute(
            args,
            () => applyConfigPaths(args),
            context,
            "config_paths",
          ),
        );
      } catch (error) {
        return toolFailure(error);
      }
    },
  );
}
