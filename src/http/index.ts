import { AsyncLocalStorage } from "node:async_hooks";

import {
  createMcpHandler,
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  isJsonContentType,
  isJSONRPCRequest,
  isLegacyRequest,
  readRequestBody,
  type Transport,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { serve } from "bun";

import { type ResolvedConfig, resolveConfig } from "../config";
import { cancelledRequestId } from "../helpers/mcp-schema";
import { WorkspaceRegistry } from "../intelligence/workspace/index.ts";
import { clearPreviewReceipts } from "../patch/engine";
import { clearSessionApprovals } from "../runtime/approval";
import type { DebugLog } from "../runtime/debug-log";
import {
  withPressureInput,
  withPressurePhase,
  withPressureReply,
} from "../runtime/pressure";
import { Telemetry } from "../runtime/telemetry";
import {
  createServer,
  installProcessFailureHandlers,
  installProcessSignalHandlers,
} from "../server/lifecycle";
import { httpRequestSignal } from "../tools/configured";
import { createIntelligenceToolService } from "../tools/intelligence.ts";

type SessionOptions = NonNullable<
  Parameters<WebStandardStreamableHTTPServerTransport["handleRequest"]>[1]
>;

// SDK 2.5 only accepts "stateless" or "reject" for legacy. Use its public
// size guard and classifier, then pass the same decoded envelope to either SDK.
async function classifyRequest(request: Request) {
  if (request.method !== "POST")
    return { legacy: await isLegacyRequest(request), options: {} };
  const body = await readRequestBody(request).catch(() => undefined);
  if (!body || body.tooLarge) {
    // The strict SDK endpoint checks the media type before these guards.
    if (!isJsonContentType(request.headers.get("content-type")))
      return { legacy: false, options: {} };
    const error = body
      ? {
          code: -32000,
          message: `Payload Too Large: Request body must not exceed ${DEFAULT_MAX_REQUEST_BODY_SIZE} bytes`,
        }
      : {
          code: -32700,
          message: "Parse error: the request body could not be read",
        };
    return Response.json(
      { jsonrpc: "2.0", error, id: null },
      { status: body ? 413 : 400 },
    );
  }
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(body.text);
  } catch {
    // With no valid envelope the SDK chooses legacy. Its transport still
    // owns session, Accept and Content-Type checks before the parse error.
    return { legacy: true, options: {} };
  }
  return {
    legacy: await isLegacyRequest(request, parsedBody),
    options: { parsedBody },
  };
}

const configuration = resolveConfig;

// Both SDK transports enqueue an entire SSE event per send. Give each POST
// its own slot, returned when the downstream reader pulls that event.
class ReplyDemand {
  constructor(readonly batch: boolean) {}

  private available = true;
  private released = false;
  private readonly waiters = new Set<() => void>();

  private previous?: Promise<void>;
  private complete?: () => void;
  private terminal = false;

  // Reserve a batch position before the SDK invokes a handler. The SDK
  // validates and bounds the input batch; waiting positions carry no result.
  async admit() {
    const prior = this.previous;
    const slot = Promise.withResolvers<void>();
    this.previous = slot.promise;
    if (prior) await prior;
    if (this.released) {
      slot.resolve();
      return false;
    }
    this.complete = slot.resolve;
    return true;
  }

  async send(write: () => Promise<void>, terminal: boolean) {
    if (this.released) return write();
    if (!this.available)
      await new Promise<void>((resolve) => this.waiters.add(resolve));
    this.available = false;
    this.terminal = terminal;
    try {
      await write();
    } catch (error) {
      this.pulled();
      throw error;
    }
  }

  pulled() {
    if (this.terminal) {
      this.terminal = false;
      this.complete?.();
      this.complete = undefined;
    }
    const next = this.waiters.values().next().value;
    if (!next) this.available = true;
    else {
      this.waiters.delete(next);
      next();
    }
  }

  release = () => {
    this.released = true;
    this.complete?.();
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
  };
}

const responseDemand = new AsyncLocalStorage<ReplyDemand>();

async function serveExchange(
  request: Request,
  shutdown: AbortSignal,
  batch: boolean,
  handle: () => Promise<Response>,
) {
  if (request.method !== "POST")
    return httpRequestSignal.run(request.signal, handle);
  const demand = new ReplyDemand(batch);
  const cancelled = new AbortController();
  const signal = AbortSignal.any([request.signal, shutdown, cancelled.signal]);
  const response = await httpRequestSignal.run(signal, () =>
    responseDemand.run(demand, handle),
  );
  if (
    !response.body ||
    !response.headers.get("content-type")?.startsWith("text/event-stream")
  ) {
    demand.release();
    return response;
  }
  const reader = response.body.getReader();
  if (signal.aborted) demand.release();
  else signal.addEventListener("abort", demand.release, { once: true });
  const finish = () => {
    signal.removeEventListener("abort", demand.release);
    demand.release();
  };
  void reader.closed.then(finish, finish);
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else {
          controller.enqueue(value);
          // Keep-alive comments do not represent SDK message sends.
          if (value[0] !== 0x3a) demand.pulled();
        }
      },
      cancel(reason) {
        cancelled.abort(reason);
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(stream, response);
}

// Both SDK transports send a terminal JSON-RPC frame after the handler settles.
function observeReplies(transport: Transport, disconnected: () => boolean) {
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    const write = () =>
      withPressureReply(message, () => send(message, options), disconnected);
    const demand = responseDemand.getStore();
    const terminal = "id" in message && !("method" in message);
    const related = options?.relatedRequestId !== undefined || terminal;
    return demand && related && !disconnected()
      ? demand.send(write, terminal)
      : write();
  };
}

// The SDK validates the complete batch and registers stream IDs before
// onmessage. Gate requests there, never control notifications or responses.
function admitBatchRequests(
  transport: WebStandardStreamableHTTPServerTransport,
) {
  const dispatch = transport.onmessage;
  if (!dispatch) return;
  const pending = new Map<string | number, () => void>();
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    if (
      "id" in message &&
      !("method" in message) &&
      (typeof message.id === "string" || typeof message.id === "number")
    )
      pending.delete(message.id);
    return send(message, options);
  };
  transport.onmessage = (message, extra) => {
    const demand = responseDemand.getStore();
    if (!demand?.batch || !isJSONRPCRequest(message)) {
      const id = cancelledRequestId(message);
      if (id !== undefined) pending.get(id)?.();
      return dispatch(message, extra);
    }
    let cancelled = false;
    let active = false;
    const settleCancellation = () =>
      transport.send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32000, message: "Request cancelled" },
      });
    // A cancellation can arrive in a different POST. The SDK aborts its
    // handler and suppresses the terminal send, so settle the original stream.
    pending.set(
      message.id,
      AsyncLocalStorage.bind(() => {
        cancelled = true;
        if (active)
          void settleCancellation().catch((error) =>
            transport.onerror?.(error),
          );
      }),
    );
    void demand
      .admit()
      .then((allowed) => {
        if (!allowed || cancelled || httpRequestSignal.getStore()?.aborted)
          return settleCancellation();
        active = true;
        return dispatch(message, extra);
      })
      .catch((error) => transport.onerror?.(error));
  };
}

function httpBinding(config: ResolvedConfig) {
  return { hostname: config.http.host };
}
function sessionRuntime(config: ResolvedConfig, debug?: DebugLog) {
  const SESSION_TIMEOUT_MS = config.http.sessionTimeoutMs;
  const SESSION_SWEEP_INTERVAL_MS = config.http.sessionSweepIntervalMs;

  const sessions = new Map<
    string,
    {
      transport: WebStandardStreamableHTTPServerTransport;
      server: ReturnType<typeof createServer>;
      lastActivity: number;
    }
  >();

  let closing = false;
  const servers = new Set<ReturnType<typeof createServer>>();
  const cleanup = new Set<Promise<void>>();
  const setupAbort = new AbortController();
  const requestTelemetry = new AsyncLocalStorage<Telemetry>();
  const telemetry = new Telemetry({ transport: "http", debug });

  function closeServer(server: ReturnType<typeof createServer>) {
    servers.delete(server);
    const pending = server.close();
    cleanup.add(pending);
    void pending.finally(() => cleanup.delete(pending)).catch(() => undefined);
    return pending;
  }

  // Clean up idle sessions periodically
  let sessionSweep: ReturnType<typeof setInterval> | undefined;

  function discardSession(sessionId: string) {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    clearSessionApprovals(sessionId, session.server);
    void closeServer(session.server).catch(() => undefined);
  }

  async function closeSession(sessionId: string) {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    clearSessionApprovals(sessionId, session.server);
    await closeServer(session.server);
  }

  function sweepExpiredSessions() {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.lastActivity > SESSION_TIMEOUT_MS) discardSession(id);
    }
  }

  function startSessionSweep() {
    sessionSweep = setInterval(sweepExpiredSessions, SESSION_SWEEP_INTERVAL_MS);
  }

  async function existingSessionRequest(
    request: Request,
    sessionId: string,
    options: SessionOptions,
    closeAfterResponse = false,
  ) {
    const session = sessions.get(sessionId);
    if (!session) return new Response("Session not found", { status: 404 });
    session.lastActivity = Date.now();
    try {
      return await requestTelemetry.run(session.server.telemetry, () =>
        session.transport.handleRequest(request, options),
      );
    } finally {
      if (closeAfterResponse) await closeSession(sessionId);
    }
  }

  function sessionTransport(server: ReturnType<typeof createServer>) {
    const transport = new WebStandardStreamableHTTPServerTransport({
      // SDK comments bypass send and can fill an unread stream indefinitely.
      keepAliveMs: 0,
      onsessionclosed: discardSession,
      onsessioninitialized: (sessionId) => {
        if (closing) return;
        sessions.set(sessionId, {
          lastActivity: Date.now(),
          server,
          transport,
        });
      },
      sessionIdGenerator: () => crypto.randomUUID(),
    });
    observeReplies(
      transport,
      () => closing || httpRequestSignal.getStore()?.aborted === true,
    );
    return transport;
  }

  async function createSession(request: Request, options: SessionOptions) {
    const server = createServer({}, { debug }, {}, { transport: "http" });
    servers.add(server);
    const transport = sessionTransport(server);
    const signal = AbortSignal.any([request.signal, setupAbort.signal]);
    let interrupt: () => void;
    const interrupted = new Promise<never>((_resolve, reject) => {
      interrupt = () => reject(signal.reason);
      signal.addEventListener("abort", interrupt, { once: true });
    });
    const connected = server.connect(transport);
    // A delayed connection must release resources even after shutdown returned.
    void connected
      .then(async () => {
        if (signal.aborted) {
          await transport.close();
          await closeServer(server);
        }
      })
      .catch(() => undefined);
    try {
      signal.throwIfAborted();
      await Promise.race([connected, interrupted]);
      admitBatchRequests(transport);
      const response = await Promise.race([
        requestTelemetry.run(server.telemetry, () =>
          transport.handleRequest(request, options),
        ),
        interrupted,
      ]);
      if (![...sessions.values()].some((session) => session.server === server))
        await closeServer(server);
      return response;
    } catch (error) {
      await closeServer(server).catch((closeError) => {
        process.stderr.write(
          `ast-mcp HTTP setup cleanup failed: ${closeError instanceof Error ? closeError.message : String(closeError)}\n`,
        );
      });
      if (closing) return new Response("Server shutting down", { status: 503 });
      throw error;
    } finally {
      signal.removeEventListener("abort", interrupt!);
    }
  }

  async function sessionRequest(request: Request, options: SessionOptions) {
    const sessionId = request.headers.get("mcp-session-id");
    if (request.method === "GET" || request.method === "DELETE") {
      if (!sessionId)
        return new Response("Missing session ID", { status: 400 });
      return existingSessionRequest(
        request,
        sessionId,
        options,
        request.method === "DELETE",
      );
    }
    if (request.method !== "POST")
      return new Response("Method not allowed", { status: 405 });
    return sessionId
      ? existingSessionRequest(request, sessionId, options)
      : createSession(request, options);
  }

  function modernHttpHandler() {
    const workspaceRegistry = new WorkspaceRegistry();
    // One intelligence service, telemetry client, and receipt identity serve
    // every per-request server; they close only when this handler closes.
    const intelligence = createIntelligenceToolService({});
    const receiptServerId = crypto.randomUUID();
    const handler = createMcpHandler(
      ({ requestInfo }) => {
        const server = createServer(
          {},
          {},
          { workspaceRegistry, requestScoped: true },
          { transport: "http", intelligence, telemetry, receiptServerId },
        );
        const connect = server.connect.bind(server);
        server.connect = (transport) => {
          observeReplies(
            transport,
            () => closing || requestInfo?.signal.aborted === true,
          );
          return connect(transport);
        };
        return server;
      },
      { legacy: "reject", responseMode: "sse", keepAliveMs: 0 },
    );
    const closeHandler = handler.close.bind(handler);
    let closePromise: Promise<void> | undefined;
    handler.close = () => {
      closePromise ??= (async () => {
        try {
          await closeHandler();
        } finally {
          clearPreviewReceipts(receiptServerId);
          try {
            await intelligence.close?.();
          } finally {
            await telemetry.close();
          }
        }
      })();
      return closePromise;
    };
    return handler;
  }

  async function handleMcpRequest(
    request: Request,
    server: Pick<Bun.Server<unknown>, "timeout">,
    modernHandler: ReturnType<typeof modernHttpHandler>,
  ) {
    if (closing) return new Response("Server shutting down", { status: 503 });
    const url = new URL(request.url);
    if (url.pathname !== "/mcp")
      return new Response("Not found", { status: 404 });
    server.timeout(request, 0);
    return withPressureInput(
      Number(request.headers.get("content-length")),
      async () => {
        const route = await withPressurePhase("unknown", "dispatch", () =>
          classifyRequest(request),
        );
        if (route instanceof Response) return route;
        if (closing)
          return new Response("Server shutting down", { status: 503 });
        return serveExchange(
          request,
          setupAbort.signal,
          route.legacy &&
            "parsedBody" in route.options &&
            Array.isArray(route.options.parsedBody),
          () =>
            route.legacy
              ? sessionRequest(request, route.options)
              : modernHandler.fetch(request, route.options),
        );
      },
    );
  }

  async function shutdownHttpServer(
    httpServer: ReturnType<typeof serve>,
    modernHandler: ReturnType<typeof modernHttpHandler>,
  ) {
    closing = true;
    setupAbort.abort(new Error("HTTP server shutting down"));
    httpServer.stop(false);
    if (sessionSweep) clearInterval(sessionSweep);
    const activeSessions = [...sessions.entries()];
    for (const [sessionId, session] of activeSessions)
      clearSessionApprovals(sessionId, session.server);
    const results = await Promise.allSettled([
      ...[...servers].map(closeServer),
      ...cleanup,
      modernHandler.close(),
    ]);
    sessions.clear();
    httpServer.stop(true);
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
  return {
    handleMcpRequest,
    modernHttpHandler,
    shutdownHttpServer,
    startSessionSweep,
    reportException(error: unknown) {
      // Never borrow consent from an unrelated session. Outside a request
      // the shared controller has no selected policy and only accounts locally.
      (requestTelemetry.getStore() ?? telemetry).reportException(error);
    },
  };
}

export async function startHttpServer(
  overrides: { host?: string; port?: number; debug?: DebugLog } = {},
) {
  const config = await configuration();
  const runtime = sessionRuntime(config, overrides.debug);
  const modernHandler = runtime.modernHttpHandler();
  const httpServer = serve({
    fetch: (request, server) =>
      runtime.handleMcpRequest(request, server, modernHandler),
    port: overrides.port ?? config.http.port,
    ...httpBinding({
      ...config,
      http: { ...config.http, host: overrides.host ?? config.http.host },
    }),
  });
  runtime.startSessionSweep();
  let shutdown: Promise<void> | undefined;
  const close = () => {
    shutdown ??= Promise.resolve().then(async () => {
      try {
        await runtime.shutdownHttpServer(httpServer, modernHandler);
      } finally {
        await overrides.debug?.close();
        disposeSignals?.();
        disposeFailures?.();
      }
    });
    return shutdown;
  };
  const disposeSignals = installProcessSignalHandlers(close);
  const disposeFailures = installProcessFailureHandlers(
    close,
    process,
    5000,
    runtime.reportException,
  );
  return Object.assign(httpServer, { close });
}

if (import.meta.main) await startHttpServer();
