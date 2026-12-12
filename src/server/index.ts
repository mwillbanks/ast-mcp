import { randomUUID } from "node:crypto";

import {
  McpServer,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/server";

import packageJson from "../../package.json" with { type: "json" };
import {
  negotiatedToolList,
  negotiatedToolResult,
} from "../helpers/mcp-schema";
import type { IntelligenceRuntimeOptions } from "../intelligence/lifecycle/service.ts";
import { clearPreviewReceipts } from "../patch/engine.ts";
import {
  clearSessionApprovals,
  recordApprovalTransportFailure,
  setReceiptServerId,
} from "../runtime/approval";
import { createDeadline } from "../runtime/deadline";
import { Telemetry, type TelemetryOptions } from "../runtime/telemetry";
import { registerSkills } from "../skills";
import tools from "../tools";
import type { createSharedNativeAdmission } from "../tools/code-intelligence";
import type { ExecutionOptions } from "../tools/configured";
import {
  createIntelligenceToolService,
  type IntelligenceToolService,
} from "../tools/intelligence.ts";

export interface ServerOptions {
  approvalTimeoutMs?: number;
  diagnosticsFetch?: typeof fetch;
  intelligence?: IntelligenceToolService;
  nativeAdmission?: ReturnType<typeof createSharedNativeAdmission>;
  receiptServerId?: string;
  telemetry?: Telemetry;
  transport?: "stdio" | "http" | "unknown";
}

// Request-scoped (modern HTTP) servers are created per request; their preview
// receipts bind to this stable identity instead of the ephemeral server.
const REQUEST_SCOPED_RECEIPT_SERVER_ID = randomUUID();

export function createServer(
  intelligenceOptions: IntelligenceRuntimeOptions = {},
  telemetryOptions: TelemetryOptions = {},
  execution: ExecutionOptions = {},
  options: ServerOptions = {},
) {
  const approvalTimeoutMs = options.approvalTimeoutMs ?? 60_000;
  const server = new McpServer(
    {
      name: "ast-mcp",
      version: packageJson.version,
    },
    {
      supportedProtocolVersions: ["2026-07-28", ...SUPPORTED_PROTOCOL_VERSIONS],
      inputRequired: { maxRounds: 128, roundTimeoutMs: approvalTimeoutMs },
    },
  );

  const projectCallToolResult = server.server.projectCallToolResult.bind(
    server.server,
  );
  server.server.projectCallToolResult = ((result, outputSchema) =>
    negotiatedToolResult(
      projectCallToolResult(result, outputSchema),
      server.server.getNegotiatedProtocolVersion(),
    )) as typeof server.server.projectCallToolResult;
  const setRequestHandler = server.server.setRequestHandler.bind(server.server);
  server.server.setRequestHandler = ((method: string, ...rest: unknown[]) => {
    const handler = rest[0];
    if (method === "tools/list" && typeof handler === "function")
      rest[0] = async (...args: unknown[]) =>
        negotiatedToolList(
          await handler(...args),
          server.server.getNegotiatedProtocolVersion(),
        );
    return (setRequestHandler as (...args: unknown[]) => void)(method, ...rest);
  }) as typeof server.server.setRequestHandler;

  // The legacy input-required shim bypasses elicitInput and sends requests directly.
  const request = server.server.request.bind(server.server);
  server.server.request = ((...args: unknown[]) => {
    let cancelDeadline: (() => void) | undefined;
    if ((args[0] as { method?: string }).method === "elicitation/create") {
      const optionsIndex = args.length >= 3 ? 2 : 1;
      const requestOptions = args[optionsIndex] as
        | Parameters<typeof server.server.elicitInput>[1]
        | undefined;
      const probe =
        (args[0] as { params?: { _meta?: Record<string, unknown> } }).params
          ?._meta?.["io.ast-mcp/probe"] === true;
      const deadlineMs = probe
        ? Math.min(approvalTimeoutMs, 5000)
        : approvalTimeoutMs;
      const deadline = createDeadline(deadlineMs, requestOptions?.signal);
      cancelDeadline = deadline.dispose;
      args[optionsIndex] = {
        ...requestOptions,
        maxTotalTimeout: Math.min(
          requestOptions?.maxTotalTimeout ?? deadlineMs,
          deadlineMs,
        ),
        signal: deadline.signal,
      };
    }
    return Reflect.apply(request, undefined, args)
      .catch((error: unknown) => {
        if ((args[0] as { method?: string }).method === "elicitation/create")
          recordApprovalTransportFailure(
            server,
            (args[0] as { params?: { _meta?: Record<string, unknown> } }).params
              ?._meta?.["io.ast-mcp/approvalChallenge"],
            error,
          );
        throw error;
      })
      .finally(() => cancelDeadline?.());
  }) as typeof server.server.request;

  if (options.receiptServerId)
    setReceiptServerId(server, options.receiptServerId);
  else if (execution.requestScoped)
    setReceiptServerId(server, REQUEST_SCOPED_RECEIPT_SERVER_ID);
  const telemetry = options.telemetry ?? new Telemetry(telemetryOptions);
  const intelligence =
    options.intelligence ?? createIntelligenceToolService(intelligenceOptions);
  tools(server, {
    intelligence,
    nativeAdmission: options.nativeAdmission,
    telemetry,
    execution,
    diagnostics: {
      fetch: options.diagnosticsFetch,
      transport: options.transport,
    },
  });
  registerSkills(server);
  const closeServer = server.close.bind(server);
  let closePromise: Promise<void> | undefined;
  server.close = () => {
    closePromise ??= Promise.resolve().then(async () => {
      try {
        await closeServer();
      } finally {
        clearSessionApprovals(undefined, server);
        // Per-request servers must not destroy receipts owned by the stable identity.
        if (!execution.requestScoped) clearPreviewReceipts(server);
        try {
          if (!options.intelligence) await intelligence.close?.();
        } finally {
          if (!options.telemetry) await telemetry.close();
        }
      }
    });
    return closePromise;
  };

  server.server.onclose = () => {
    void server.close().catch((error) => {
      process.stderr.write(
        `ast-mcp connection cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      if (!options.intelligence && !options.telemetry) process.exitCode = 1;
    });
  };

  return Object.assign(server, { telemetry });
}
