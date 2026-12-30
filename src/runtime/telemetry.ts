import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { PostHogMCP, PostHogMCPOptions } from "@posthog/mcp";
import type { EventMessage } from "posthog-node";

import packageJson from "../../package.json" with { type: "json" };
import {
  globalTelemetryEnabled,
  resolveConfig,
  type ResolvedConfig,
} from "../config";
import { collectBytes } from "./bounded-bytes";
import { createDeadline } from "./deadline";
import {
  type DebugLog,
  debugContext,
  localReporter,
  localFailure,
  localPath,
} from "./debug-log";
import {
  allowedReason,
  failureChain,
  failureReason,
  failureSite,
  failureStage,
  type FailureSite,
  telemetryFailure,
} from "./failure-origin";
import { batchErrorOrigin, type BatchOutcome } from "./file-read";
import { packageManifest } from "./package-manifest";
import { canonicalizePathSync } from "./path-utils";

export { telemetryFailure };

declare const AST_MCP_BUILD_ID: string;
const BUILD =
  typeof AST_MCP_BUILD_ID === "string" &&
  /^[a-f0-9]{40}$/u.test(AST_MCP_BUILD_ID)
    ? AST_MCP_BUILD_ID
    : "source";
const HOST = "https://us.i.posthog.com";
const CAPTURE_URL = HOST + "/i/v1/analytics/events";
const CAPTURE_SDK_HEADERS = [
  "User-Agent",
  "PostHog-Sdk-Info",
  "PostHog-Request-Id",
  "PostHog-Attempt",
  "PostHog-Request-Timestamp",
];
const EVENT_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const TOKEN = "phc_usiY5ZV4ZV4G2NALf4dif826qU4qjLNi8Hc53m6Jb67t";
const PACKAGE_ROOT = canonicalizePathSync(
  path.resolve(
    import.meta.dir,
    import.meta.dir.endsWith(path.sep + "dist") ? ".." : "../..",
  ),
);
declare const AST_MCP_SOURCE_FILES: string[];
let packageFiles: Set<string> | undefined;
function packageFrame(filename: string): boolean {
  packageFiles ??= new Set(
    typeof AST_MCP_SOURCE_FILES !== "undefined"
      ? AST_MCP_SOURCE_FILES
      : packageManifest(PACKAGE_ROOT),
  );
  return packageFiles.has(filename);
}
const ERROR_TYPES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
]);
type Policy = ResolvedConfig["telemetry"];
type Sdk = Pick<PostHogMCP, "captureToolCall" | "capture" | "shutdown">;
type SdkFactory = (token: string, options: PostHogMCPOptions) => Sdk;

export interface TelemetryOptions {
  debug?: DebugLog;
  transport?: "stdio" | "http" | "unknown";
  fetch?: (url: string, options: RequestInit) => Promise<Response>;
  globalEnabled?: () => Promise<boolean>;
  startupConfig?: () => Promise<ResolvedConfig>;
  loadSdk?: () => Promise<SdkFactory>;
  maxPending?: number;
  shutdownMs?: number;
  requestTimeoutMs?: number;
  slowToolMs?: number;
  yieldToEventLoop?: () => Promise<void>;
  now?: () => number;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

interface BatchSummary {
  rejected: number;
  unexpected: number;
  firstUnexpected?: number;
}

export function summarizeBatch(
  items: readonly BatchOutcome<unknown>[],
): BatchSummary {
  const summary: BatchSummary = { rejected: 0, unexpected: 0 };
  items.forEach((item, index) => {
    if (item.status !== "rejected") return;
    summary.rejected++;
    if (
      telemetryFailure(batchErrorOrigin(item.error)).outcome ===
      "unexpected_error"
    ) {
      summary.unexpected++;
      summary.firstUnexpected ??= index;
    }
  });
  return summary;
}

interface CaptureFailure extends FailureContext {
  error: unknown;
  stalled?: boolean;
}

interface ToolScope {
  policy?: Policy;
  failure?: CaptureFailure;
}

function transportName(value: unknown) {
  return value === "stdio" || value === "http" ? value : "unknown";
}

function framePosition(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

type FrameStatus = "present" | "absent" | "unparseable" | "filtered";
interface FailureContext {
  batch?: BatchSummary;
  process?: boolean;
}
interface PackageFrame {
  filename: string;
  lineno: number;
  colno: number;
  function: "<anonymous>";
  in_app: true;
  platform: "node:javascript";
}

function frame(
  filename: unknown,
  lineno: unknown,
  colno: unknown,
): PackageFrame[] {
  if (
    typeof filename !== "string" ||
    !filename.startsWith("ast-mcp/") ||
    !packageFrame(filename.slice("ast-mcp/".length)) ||
    !framePosition(lineno) ||
    !framePosition(colno)
  )
    return [];
  return [
    {
      filename,
      lineno,
      colno,
      function: "<anonymous>",
      in_app: true,
      platform: "node:javascript",
    },
  ];
}

function packageStack(stack: unknown) {
  const frames: PackageFrame[] = [];
  let status: FrameStatus = stack ? "unparseable" : "absent";
  if (typeof stack === "string") {
    for (const line of stack.slice(0, 32768).split("\n", 65).slice(1)) {
      const match = /^\s*at (.+):(\d+):(\d+)\)?$/u.exec(line);
      if (!match) continue;
      status = "filtered";
      const location = match[1]!;
      const start = location.indexOf(" (");
      const raw =
        start < 0 || path.isAbsolute(location) || location.startsWith("file://")
          ? location
          : location.slice(start + 2);
      try {
        const file = raw.startsWith("file://")
          ? fileURLToPath(raw)
          : raw.replaceAll("\\", "/");
        if (!path.isAbsolute(file)) continue;
        const relative = path
          .relative(PACKAGE_ROOT, canonicalizePathSync(file))
          .split(path.sep)
          .join("/");
        frames.push(
          ...frame("ast-mcp/" + relative, Number(match[2]), Number(match[3])),
        );
      } catch {
        // An invalid file URL or unavailable source manifest is not evidence.
      }
      if (frames.length === 20) break;
    }
  }
  return { frames, status: frames.length ? ("present" as const) : status };
}

function exceptionList(name: unknown, frames: PackageFrame[]) {
  return [
    {
      type: typeof name === "string" && ERROR_TYPES.has(name) ? name : "Error",
      value: "Unexpected AST MCP failure",
      mechanism: { type: "generic", handled: true },
      stacktrace: { type: "raw", frames },
    },
  ];
}

export interface RemoteFailure {
  outcome: "operational_error" | "unexpected_error";
  error_code: string;
  site_id: FailureSite;
  stage: ReturnType<typeof failureStage>;
  reason: string;
  frame_status: FrameStatus;
  batch_rejected?: number;
  batch_unexpected?: number;
  $exception_level?: "error";
  $exception_list?: ReturnType<typeof exceptionList>;
}

function batchCounts(rejected: unknown, unexpected: unknown) {
  if (
    typeof rejected === "number" &&
    Number.isSafeInteger(rejected) &&
    rejected > 0 &&
    rejected <= 50 &&
    typeof unexpected === "number" &&
    Number.isSafeInteger(unexpected) &&
    unexpected >= 0 &&
    unexpected <= rejected
  ) {
    return { batch_rejected: rejected, batch_unexpected: unexpected };
  }
  return {};
}

export function projectRemoteFailure(
  error: unknown,
  context: FailureContext,
): RemoteFailure {
  const chain = failureChain(error).reverse();
  const tagged = chain.find(({ origin }) => origin);
  const site =
    tagged?.origin?.site ??
    (context.process
      ? "process.failure"
      : context.batch
        ? "read.batch"
        : "unknown");
  const failure = context.process
    ? { code: "unexpected_error", outcome: "unexpected_error" as const }
    : (tagged?.origin ?? telemetryFailure(error));
  let name: unknown;
  let stack = packageStack(undefined);
  for (const { value } of chain) {
    try {
      const candidate = packageStack(value.stack);
      if (candidate.frames.length || value === tagged?.value || !tagged) {
        stack = candidate;
        name = value.name;
      }
      if (candidate.frames.length || value === tagged?.value) break;
    } catch {
      // Private throwables can contain getters that throw.
    }
  }
  return {
    site_id: site,
    stage: failureStage(site),
    reason: tagged?.origin?.reason ?? failure.code,
    outcome: failure.outcome,
    error_code: failure.code,
    frame_status: stack.status,
    ...batchCounts(context.batch?.rejected, context.batch?.unexpected),
    ...(failure.outcome === "unexpected_error"
      ? {
          $exception_level: "error",
          $exception_list: exceptionList(name, stack.frames),
        }
      : {}),
  };
}

/** Rebuild events from approved values; neither SDK metadata nor arbitrary strings survive. */
export function filterTelemetryEvent(
  event: EventMessage,
  sessionId: string,
  knownTools: ReadonlySet<string>,
): EventMessage | null {
  if (
    event.event !== "$mcp_tool_call" &&
    event.event !== "$mcp_tool_stalled" &&
    event.event !== "$exception"
  )
    return null;
  const input = record(event.properties);
  const outcome = input.outcome;
  if (
    outcome !== "success" &&
    outcome !== "operational_error" &&
    outcome !== "unexpected_error"
  )
    return null;
  if (event.event === "$exception" && outcome !== "unexpected_error")
    return null;
  const toolName =
    typeof input.$mcp_tool_name === "string" &&
    knownTools.has(input.$mcp_tool_name)
      ? input.$mcp_tool_name
      : "unknown";
  const duration =
    typeof input.$mcp_duration_ms === "number" &&
    Number.isFinite(input.$mcp_duration_ms)
      ? Math.max(0, Math.min(input.$mcp_duration_ms, 86_400_000))
      : 0;
  const properties: Record<string, unknown> = {
    $mcp_source: "posthog_mcp_analytics",
    $mcp_tool_name: toolName,
    $mcp_duration_ms: duration,
    $mcp_is_error: outcome !== "success",
    $mcp_server_name: "ast-mcp",
    $mcp_server_version: packageJson.version,
    $mcp_server_build: BUILD,
    transport: transportName(input.transport),
    $session_id: sessionId,
    $process_person_profile: false,
    $geoip_disable: true,
    outcome,
  };
  if (outcome !== "success") {
    const site = failureSite(input.site_id);
    properties.site_id = site;
    properties.failure_stage = failureStage(site);
    properties.reason = failureReason(
      site,
      input.reason,
      allowedReason(input.error_code) ? input.error_code : "unexpected_error",
    );
    properties.frame_status =
      input.frame_status === "filtered" ||
      input.frame_status === "unparseable" ||
      input.frame_status === "present"
        ? input.frame_status
        : "absent";
  }
  Object.assign(
    properties,
    batchCounts(input.batch_rejected, input.batch_unexpected),
  );
  if (allowedReason(input.error_code)) {
    properties.error_code = input.error_code;
    properties.$mcp_error_type = input.error_code;
  }
  if (event.event === "$exception") {
    // This field is produced only from our sanitized Error, then rebuilt again at transmission.
    const exception = record(
      Array.isArray(input.$exception_list)
        ? input.$exception_list[0]
        : undefined,
    );
    const stacktrace = record(exception.stacktrace);
    const frames = Array.isArray(stacktrace.frames) ? stacktrace.frames : [];
    const safeFrames = frames.slice(0, 20).flatMap((entry) => {
      const item = record(entry);
      return frame(item.filename, item.lineno, item.colno);
    });
    if (safeFrames.length) properties.frame_status = "present";
    else if (frames.length || properties.frame_status === "present")
      properties.frame_status = "filtered";
    properties.$exception_level = "error";
    properties.$exception_list = exceptionList(exception.type, safeFrames);
  }
  return {
    event: event.event,
    distinctId: sessionId,
    properties,
    disableGeoip: true,
  };
}

export class Telemetry {
  readonly #scope = new AsyncLocalStorage<ToolScope>();
  readonly #localSession: string;
  // SDK flushes can run in another request or outside any operation. Only
  // the event UUID crosses that boundary; operation IDs stay in this map.
  readonly #deliveryOwners = new Map<
    string,
    NonNullable<ReturnType<typeof localReporter>>
  >();
  #finishDelivery(uuid: string, outcome: string, status?: number) {
    const owner = this.#deliveryOwners.get(uuid);
    if (!owner) return;
    this.#deliveryOwners.delete(uuid);
    owner({ event: "delivery", outcome, status });
  }
  #deliveryRecord(outcome: string) {
    const log = this.options.debug;
    if (!log?.enabled) return;
    const report = localReporter();
    const record = {
      event: "delivery",
      session: this.#localSession,
      outcome,
    } as const;
    if (report) report(record);
    else log.write(record);
  }
  #droppedCaptures = 0;
  readonly #delivery = {
    processFailures: 0,
    admitted: 0,
    filtered: 0,
    attempted: 0,
    initialization: 0,
    unsupported: 0,
    transport: 0,
    timeout: 0,
    unacknowledged: 0,
    acknowledged: 0,
  };
  get delivery() {
    return { ...this.#delivery };
  }
  get droppedCaptures(): number {
    return this.#droppedCaptures;
  }
  #hasCapacity(): boolean {
    if (this.#pending.size < (this.options.maxPending ?? 64)) return true;
    this.#droppedCaptures++;
    this.#deliveryRecord("saturated");
    return false;
  }
  recordBatch(items: readonly BatchOutcome<unknown>[]): void {
    const scope = this.#scope.getStore();
    if (!scope) return;
    const report = localReporter();
    if (report)
      items.forEach((item, index) => {
        if (item.status === "rejected")
          report({
            event: "failure",
            index,
            ...localFailure(batchErrorOrigin(item.error)),
          });
      });
    const batch = summarizeBatch(items);
    const failure =
      batch.firstUnexpected === undefined
        ? items.find((item) => item.status === "rejected")
        : items[batch.firstUnexpected];
    if (failure?.status === "rejected")
      scope.failure = { error: batchErrorOrigin(failure.error), batch };
  }
  readonly #knownTools = new Set<string>();
  #sessionId = Bun.randomUUIDv7();
  #sessionStarted: number;
  readonly #pending = new Set<Promise<void>>();
  readonly #watchdogs = new Set<ReturnType<typeof setTimeout>>();
  readonly #globalEnabled: () => Promise<boolean>;
  #sdk: Promise<Sdk | undefined> | undefined;
  #closed = false;
  #terminated = false;
  readonly #shutdown = new AbortController();
  #closing: Promise<void> | undefined;
  constructor(readonly options: TelemetryOptions = {}) {
    this.#localSession = options.debug?.enabled ? crypto.randomUUID() : "";
    this.#globalEnabled = options.globalEnabled ?? globalTelemetryEnabled;
    this.#sessionStarted = (options.now ?? Date.now)();
  }
  #rotateSession(): void {
    const now = (this.options.now ?? Date.now)();
    if (now - this.#sessionStarted >= 23 * 60 * 60 * 1000) {
      this.#sessionId = Bun.randomUUIDv7();
      this.#sessionStarted = now;
    }
  }
  register(name: string): void {
    this.#knownTools.add(name);
  }
  select(config: ResolvedConfig): void {
    const scope = this.#scope.getStore();
    if (scope)
      scope.policy = scope.policy
        ? {
            enabled: scope.policy.enabled && config.telemetry.enabled,
            globalEnabled:
              scope.policy.globalEnabled && config.telemetry.globalEnabled,
          }
        : config.telemetry;
    localReporter()?.({
      event: "policy",
      enabled: scope?.policy?.enabled,
      globalEnabled: scope?.policy?.globalEnabled,
      workspace: localPath(config.projectRoot),
    });
  }
  async run<T>(tool: string, operation: () => Promise<T>): Promise<T> {
    return debugContext(
      this.options.debug,
      this.#localSession,
      this.#knownTools.has(tool) ? tool : "unknown",
      () => this.#run(tool, operation),
    );
  }
  async #run<T>(tool: string, operation: () => Promise<T>): Promise<T> {
    const scope: ToolScope = {};
    localReporter()?.({
      event: "operation_start",
      transport: transportName(this.options.transport),
    });
    const start = performance.now();
    return this.#scope.run(scope, async () => {
      const watchdog = setTimeout(() => {
        this.#watchdogs.delete(watchdog);
        this.#enqueue(tool, performance.now() - start, scope.policy, {
          error: Object.assign(new Error("Tool is still running"), {
            code: "tool_stalled",
          }),
          stalled: true,
        });
      }, this.options.slowToolMs ?? 15_000);
      watchdog.unref?.();
      this.#watchdogs.add(watchdog);
      try {
        const result = await operation();
        const cleanup =
          tool === "file_delete" ? record(record(result).cleanup) : {};
        const incomplete =
          cleanup.status === "failed" || cleanup.status === "deferred";
        const code =
          typeof cleanup.code === "string" &&
          ["EACCES", "EPERM", "lock_deadline", "lock_fenced"].includes(
            cleanup.code,
          )
            ? cleanup.code
            : "cleanup_failed";
        this.#enqueue(
          tool,
          performance.now() - start,
          scope.policy,
          incomplete
            ? {
                error: Object.assign(
                  new Error(
                    "File deletion committed with incomplete directory cleanup",
                  ),
                  { code },
                ),
              }
            : scope.failure,
        );
        return result;
      } catch (error) {
        this.#enqueue(
          tool,
          performance.now() - start,
          scope.policy,
          scope.failure ?? { error },
        );
        throw error;
      } finally {
        clearTimeout(watchdog);
        this.#watchdogs.delete(watchdog);
      }
    });
  }
  reportException(error: unknown, startupFallback = false): void {
    if (this.options.debug?.enabled)
      this.options.debug.write({
        event: "failure",
        phase: "process",
        session: this.#localSession,
        ...localFailure(error),
      });
    this.#delivery.processFailures++;
    const scope = this.#scope.getStore();
    if (scope || !startupFallback) {
      this.#enqueue("unknown", 0, scope?.policy, { error, process: true });
      return;
    }
    if (this.#closed || !this.#hasCapacity()) return;
    const capture = (async () => {
      const config = await (this.options.startupConfig ?? resolveConfig)();
      if (config.telemetry.enabled && config.telemetry.globalEnabled)
        await this.#capture("unknown", 0, { error, process: true });
    })().catch(() => undefined);
    this.#pending.add(capture);
    void capture.finally(() => this.#pending.delete(capture));
  }
  #enqueue(
    tool: string,
    duration: number,
    policy?: Policy,
    failure?: CaptureFailure,
  ): void {
    const report = localReporter();
    if (report && !failure?.process) {
      if (failure && !failure.stalled && !failure.batch)
        report({ event: "failure", ...localFailure(failure.error) });
      report({
        event: failure?.stalled ? "stall" : "operation_end",
        duration,
        outcome: failure ? telemetryFailure(failure.error).outcome : "ok",
      });
    }
    if (
      this.#closed ||
      !policy?.enabled ||
      !policy.globalEnabled ||
      !this.#hasCapacity()
    )
      return;
    const capture = this.#capture(tool, duration, failure).catch(() =>
      this.#deliveryRecord("capture_failed"),
    );
    this.#pending.add(capture);
    void capture.finally(() => this.#pending.delete(capture));
  }
  async #capture(
    tool: string,
    duration: number,
    thrown?: CaptureFailure,
  ): Promise<void> {
    if (this.#terminated || !(await this.#globalEnabled()) || this.#terminated)
      return;
    this.#delivery.admitted++;
    this.#sdk ??= this.#createSdk();
    const sdk = await this.#sdk;
    if (
      !sdk ||
      this.#terminated ||
      !(await this.#globalEnabled()) ||
      this.#terminated
    )
      return;
    this.#rotateSession();
    const failure = thrown && projectRemoteFailure(thrown.error, thrown);
    const properties: Record<string, unknown> = {
      transport: transportName(this.options.transport),
      outcome: failure?.outcome ?? "success",
    };
    if (failure) {
      const { stage, ...safe } = failure;
      Object.assign(properties, safe, { failure_stage: stage });
    }
    if (thrown?.stalled) {
      sdk.capture({
        event: "$mcp_tool_stalled",
        distinctId: this.#sessionId,
        properties: {
          ...properties,
          $mcp_tool_name: this.#knownTools.has(tool) ? tool : "unknown",
          $mcp_duration_ms: duration,
        },
      });
    } else if (!thrown?.process) {
      sdk.captureToolCall({
        toolName: this.#knownTools.has(tool) ? tool : "unknown",
        durationMs: duration,
        isError: thrown !== undefined,
        errorType: failure?.error_code,
        sessionId: this.#sessionId,
        properties,
      });
    }
    if (failure?.outcome === "unexpected_error") {
      sdk.capture({
        event: "$exception",
        distinctId: this.#sessionId,
        properties: {
          ...properties,
          $mcp_tool_name: this.#knownTools.has(tool) ? tool : "unknown",
          $mcp_duration_ms: duration,
        },
        _originatedFromCaptureException: true,
      });
    }
    this.#deliveryRecord("queued");
    // The MCP sink fans out through microtasks before enqueueing into posthog-node.
    if (this.options.yieldToEventLoop) await this.options.yieldToEventLoop();
    else await new Promise<void>((resolve) => setImmediate(resolve));
  }
  async #createSdk(): Promise<Sdk | undefined> {
    try {
      if (
        this.#terminated ||
        !(await this.#globalEnabled()) ||
        this.#terminated
      )
        return undefined;
      const factory = this.options.loadSdk
        ? await this.options.loadSdk()
        : await import("@posthog/mcp").then(
            ({ PostHogMCP }) =>
              (token: string, options: PostHogMCPOptions) =>
                new PostHogMCP(token, options),
          );
      if (
        this.#terminated ||
        !(await this.#globalEnabled()) ||
        this.#terminated
      )
        return undefined;
      return factory(TOKEN, {
        host: HOST,
        captureModel: false,
        enableConversationId: false,
        enableExceptionAutocapture: false,
        captureCompression: "none",
        disableGeoip: true,
        enableLocalEvaluation: false,
        featureFlagsPollingInterval: null,
        preloadFeatureFlags: false,
        personProfiles: "never",
        persistence: "memory",
        flushAt: 20,
        maxBatchSize: 40,
        maxQueueSize: 128,
        flushInterval: 10_000,
        captureMaxRetries: 0,
        // Give the SDK a separate outer watchdog. Its timeout can requeue an in-flight batch.
        requestTimeout: Math.max(
          1,
          2 * (this.options.requestTimeoutMs ?? 1000),
        ),
        beforeSend: (event) => {
          const filtered = filterTelemetryEvent(
            event,
            this.#sessionId,
            this.#knownTools,
          );
          if (!filtered) return null;
          this.#delivery.filtered++;
          const owner = this.options.debug?.enabled && localReporter();
          if (owner) {
            // One SDK queue plus an in-flight batch. Eviction is terminal locally.
            if (this.#deliveryOwners.size >= 168)
              this.#finishDelivery(
                this.#deliveryOwners.keys().next().value!,
                "unobserved",
              );
            const uuid = Bun.randomUUIDv7();
            this.#deliveryOwners.set(uuid, owner);
            return { ...filtered, uuid };
          }
          return filtered;
        },
        fetch: (url, options) => this.#transmit(url, options),
      });
    } catch {
      this.#delivery.initialization++;
      this.#deliveryRecord("initialization");
      return undefined;
    }
  }
  async #transmit(
    url: string,
    options: Parameters<NonNullable<PostHogMCPOptions["fetch"]>>[1],
  ) {
    const ignored = () => Response.json({ results: {} });
    const deliveries: string[] = [];
    const finishBatch = (outcome: string, status?: number) => {
      for (const uuid of deliveries)
        this.#finishDelivery(uuid, outcome, status);
    };
    const unsupported = () => {
      this.#delivery.unsupported++;
      finishBatch("unsupported");
      return ignored();
    };
    if (url !== CAPTURE_URL || options.method !== "POST") return unsupported();
    if (this.#terminated || !(await this.#globalEnabled()) || this.#terminated)
      return ignored();
    try {
      const body = JSON.parse(
        typeof options.body === "string" ? options.body : "",
      );
      if (!Array.isArray(body.batch) || body.batch.length > 128)
        return unsupported();
      this.#rotateSession();
      const timestamp = new Date(
        (this.options.now ?? Date.now)(),
      ).toISOString();
      const batch = body.batch.flatMap((item: unknown) => {
        const value = record(item);
        // Keep the SDK event ID so the capture response can acknowledge it.
        if (typeof value.uuid !== "string" || !EVENT_UUID.test(value.uuid))
          return [];
        if (this.#deliveryOwners.has(value.uuid)) deliveries.push(value.uuid);
        const filtered = filterTelemetryEvent(
          { event: String(value.event), properties: record(value.properties) },
          this.#sessionId,
          this.#knownTools,
        );
        if (!filtered) this.#finishDelivery(value.uuid, "filtered");
        return filtered
          ? [
              {
                event: filtered.event,
                uuid: value.uuid,
                distinct_id: this.#sessionId,
                session_id: this.#sessionId,
                timestamp,
                options: { process_person_profile: false },
                properties: filtered.properties,
              },
            ]
          : [];
      });
      this.#delivery.unsupported += body.batch.length - batch.length;
      if (
        !batch.length ||
        this.#terminated ||
        !(await this.#globalEnabled()) ||
        this.#terminated
      )
        return ignored();
      const sdkHeaders = new Headers(options.headers);
      const headers = new Headers({
        Authorization: "Bearer " + TOKEN,
        "Content-Type": "application/json",
      });
      for (const name of CAPTURE_SDK_HEADERS) {
        const value = sdkHeaders.get(name);
        if (!value) return unsupported();
        headers.set(name, value);
      }
      using deadline = createDeadline(
        this.options.requestTimeoutMs ?? 1000,
        this.#shutdown.signal,
      );
      try {
        this.#delivery.attempted += batch.length;
        const response = await (this.options.fetch ?? globalThis.fetch)(
          CAPTURE_URL,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ created_at: timestamp, batch }),
            redirect: "error",
            signal: deadline.signal,
          },
        );
        if (!response.ok || !response.body) {
          finishBatch("transport", response.status);
          this.#delivery.transport += batch.length;
          void response.body?.cancel().catch(() => {});
          return ignored();
        }
        // The SDK treats missing UUIDs as terminal. Count only explicit server acknowledgments.
        const bytes = await collectBytes(response.body, {
          limit: 64 * 1024,
          signal: deadline.signal,
          overflow: () => new Error("Oversized capture acknowledgment"),
        });
        let results: Record<string, unknown>;
        try {
          results = record(
            record(JSON.parse(new TextDecoder().decode(bytes))).results,
          );
        } catch {
          finishBatch("unacknowledged", response.status);
          this.#delivery.unacknowledged += batch.length;
          return ignored();
        }
        for (const { uuid } of batch) {
          const result = record(results[uuid]).result;
          const outcome =
            result === "ok" || result === "warning"
              ? "acknowledged"
              : "unacknowledged";
          this.#delivery[outcome]++;
          this.#finishDelivery(uuid, outcome, response.status);
        }
        return Response.json({ results });
      } catch {
        finishBatch(deadline.signal.aborted ? "timeout" : "transport");
        this.#delivery[deadline.signal.aborted ? "timeout" : "transport"] +=
          batch.length;
        return ignored();
      }
    } catch {
      return unsupported();
    }
  }
  close(): Promise<void> {
    this.#closed = true;
    for (const watchdog of this.#watchdogs) clearTimeout(watchdog);
    this.#watchdogs.clear();
    this.#closing ??= this.#close();
    return this.#closing;
  }
  async #close(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      (async () => {
        await Promise.allSettled([...this.#pending]);
        const sdk = await this.#sdk;
        if (sdk) await sdk.shutdown(this.options.shutdownMs ?? 1500);
      })().catch(() => this.#deliveryRecord("shutdown_failed")),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.options.shutdownMs ?? 1500);
      }),
    ]);
    this.#terminated = true;
    this.#shutdown.abort();
    for (const uuid of this.#deliveryOwners.keys())
      this.#finishDelivery(uuid, "unobserved");
    clearTimeout(timer);
  }
}
