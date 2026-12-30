import { AsyncLocalStorage } from "node:async_hooks";

import packageJson from "../../package.json" with { type: "json" };
import { type DebugLog, localReporter } from "./debug-log";

export type Phase = "dispatch" | "read" | "prepare" | "commit" | "reply";
export type Outcome =
  | "ok"
  | "rejected"
  | "disconnected"
  | "committed"
  | "unknown";

export interface MemorySample {
  rss: number;
  heapUsed: number;
  external: number;
}

interface PendingSample {
  tool: string;
  phase: Phase;
  bytes: number;
}

export interface Sample extends MemorySample, PendingSample {
  id: number;
  ms: number;
  active: number;
  queued: number;
  outcome: "start" | Outcome;
}

type CompletePressurePhase = (outcome: Outcome) => void;

export interface PressureLog {
  begin(tool: string, phase: Phase, bytes: number): CompletePressurePhase;
  snapshot(): readonly Sample[];
}

const CAPACITY = 64;
const KNOWN_TOOLS = new Set([
  "approval_probe",
  "callers",
  "callees",
  "config_core",
  "config_paths",
  "config_status",
  "context",
  "cycles",
  "deps",
  "diagnostics",
  "digest",
  "document_query",
  "file_capabilities",
  "file_chattr",
  "file_delete",
  "file_hash",
  "file_patch",
  "file_read",
  "file_rename",
  "file_write",
  "find_related",
  "generate",
  "graph",
  "graph_diff",
  "graph_explain",
  "graph_path",
  "graph_query",
  "implements",
  "impact",
  "index",
  "index_status",
  "map",
  "policy_check",
  "read_symbols",
  "retrieve",
  "reverse_deps",
  "run",
  "search",
  "show",
  "squeeze",
  "surface",
  "text_search",
  "trace",
  "workspace_open",
  "workspace_status",
]);
const KNOWN_PHASES = new Set<Phase>([
  "dispatch",
  "read",
  "prepare",
  "commit",
  "reply",
]);
const KNOWN_OUTCOMES = new Set<Outcome>([
  "ok",
  "rejected",
  "disconnected",
  "committed",
  "unknown",
]);

function byteBucket(bytes: number): number {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return 0;
  return 2 ** Math.ceil(Math.log2(bytes));
}

function numeric(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

export function pressureBuild() {
  return { buildVersion: packageJson.version, bunRevision: Bun.revision };
}

const UNKNOWN_MEMORY: MemorySample = { rss: 0, heapUsed: 0, external: 0 };

function readMeasurement<T>(measure: () => T, fallback: T): T {
  try {
    return measure();
  } catch {
    return fallback;
  }
}

function phaseMetadata(
  tool: string,
  phase: Phase,
  bytes: number,
): PendingSample {
  return {
    tool: KNOWN_TOOLS.has(tool) ? tool : "unknown",
    phase: KNOWN_PHASES.has(phase) ? phase : "dispatch",
    bytes: byteBucket(bytes),
  };
}

export function createPressureLog(
  now: () => number,
  sample: () => MemorySample,
  queued: () => number = () => 0,
  publish?: (sample: Sample) => void,
): PressureLog {
  const ring: Sample[] = [];
  let sequence = 0;
  let active = 0;
  let ms = 0;

  function record(
    { tool, phase, bytes }: PendingSample,
    outcome: Sample["outcome"],
  ) {
    const id = ++sequence;
    ms = Math.max(ms, numeric(readMeasurement(now, ms)));
    const memory = readMeasurement(() => {
      const { rss, heapUsed, external } = sample();
      return {
        rss: numeric(rss),
        heapUsed: numeric(heapUsed),
        external: numeric(external),
      };
    }, UNKNOWN_MEMORY);
    const transition = {
      ...memory,
      tool,
      phase,
      bytes,
      id,
      ms,
      active,
      queued: numeric(readMeasurement(queued, 0)),
      outcome,
    };
    ring[(id - 1) % CAPACITY] = transition;
    if (publish) readMeasurement(() => publish({ ...transition }), undefined);
  }

  return {
    begin(tool, phase, bytes) {
      const pending = phaseMetadata(tool, phase, bytes);
      let finished = false;
      active++;
      record(pending, "start");
      // The caller owns this state until completion, independent of the ring.
      return (outcome) => {
        if (finished) return;
        finished = true;
        active--;
        record(pending, KNOWN_OUTCOMES.has(outcome) ? outcome : "unknown");
      };
    },
    snapshot(): readonly Sample[] {
      const position = sequence % CAPACITY;
      const ordered =
        sequence <= CAPACITY
          ? ring
          : [...ring.slice(position), ...ring.slice(0, position)];
      return ordered.map((transition) => ({ ...transition }));
    },
  };
}

export interface PressureHeartbeat {
  type: "pressure-heartbeat";
  id: number;
  sample?: Sample;
  buildVersion: string;
  bunRevision: string;
}

export function createPressureHeartbeat(
  send: (heartbeat: PressureHeartbeat) => void,
) {
  let latest: Sample | undefined;
  let lastSentSample: number | undefined;
  let awaiting: number | undefined;
  let sequence = 0;
  let closed = false;

  function close() {
    closed = true;
    awaiting = undefined;
    latest = undefined;
  }

  function pulse() {
    if (closed || awaiting !== undefined) return;
    const id = ++sequence;
    awaiting = id;
    lastSentSample = latest?.id;
    try {
      send({
        type: "pressure-heartbeat",
        id,
        sample: latest,
        ...pressureBuild(),
      });
    } catch {
      close();
    }
  }

  return {
    publish(sample: Sample) {
      if (closed) return;
      latest = sample;
      pulse();
    },
    pulse,
    acknowledge(id: number) {
      if (id !== awaiting) return;
      awaiting = undefined;
      if (lastSentSample !== latest?.id) pulse();
    },
    close,
  };
}

interface PressureRuntime {
  log: PressureLog;
  queued: number;
}

let runtime: PressureRuntime | undefined;
const inputBytes = new AsyncLocalStorage<number>();

export function enableRuntimePressure(
  onSample?: (sample: Sample) => void,
  now: () => number = () => performance.now(),
  sample: () => MemorySample = process.memoryUsage,
  debug?: DebugLog,
) {
  const selected: PressureRuntime = {
    log: createPressureLog(
      now,
      sample,
      () => selected.queued,
      debug?.enabled
        ? (progress) => {
            onSample?.(progress);
            const record = {
              event:
                progress.outcome === "disconnected" ? "disconnect" : "phase",
              progress,
            } as const;
            const report = localReporter();
            if (report) report(record);
            else debug.write(record);
          }
        : onSample,
    ),
    queued: 0,
  };
  runtime = selected;
  return {
    snapshot: () => (runtime === selected ? selected.log.snapshot() : []),
    close() {
      if (runtime === selected) runtime = undefined;
    },
  };
}

export function withPressureInput<T>(bytes: number, operation: () => T): T {
  return runtime ? inputBytes.run(bytes, operation) : operation();
}

export function beginPressurePhase(tool: string, phase: Phase, bytes?: number) {
  const selected = runtime;
  if (!selected) return undefined;
  const finish = selected.log.begin(
    tool,
    phase,
    bytes ?? inputBytes.getStore() ?? 0,
  );
  return (outcome: Outcome) => {
    if (runtime === selected) finish(outcome);
  };
}

export function withPressurePhase<T>(
  tool: string,
  phase: Phase,
  operation: () => Promise<T>,
  options: {
    bytes?: number;
    result?: (value: T) => Outcome;
    error?: () => Outcome;
  } = {},
): Promise<T> {
  const end = beginPressurePhase(tool, phase, options.bytes);
  if (!end) return operation();
  return observe();

  async function observe() {
    try {
      const result = await operation();
      end?.(
        options.result
          ? readMeasurement(() => options.result!(result), "unknown")
          : "ok",
      );
      return result;
    } catch (error) {
      end?.(
        options.error ? readMeasurement(options.error, "unknown") : "rejected",
      );
      throw error;
    }
  }
}

export function queuePressureWorker(bytes: number) {
  const selected = runtime;
  if (!selected) return undefined;
  selected.queued++;
  let finish: CompletePressurePhase | undefined = selected.log.begin(
    "file_patch",
    "prepare",
    bytes,
  );
  return (outcome: Outcome) => {
    if (!finish) return;
    selected.queued--;
    const complete = finish;
    finish = undefined;
    if (runtime === selected) complete(outcome);
  };
}

interface ReplyFrame {
  method?: string;
  result?: unknown;
  error?: unknown;
}

export function withPressureReply(
  frame: ReplyFrame,
  send: () => Promise<void>,
  disconnected: () => boolean,
) {
  if (!runtime || !("id" in frame) || "method" in frame) return send();
  return withPressurePhase("unknown", "reply", send, {
    result: () => {
      if (disconnected()) return "disconnected";
      const { result } = frame;
      if (
        "error" in frame ||
        (result !== null &&
          typeof result === "object" &&
          "isError" in result &&
          result.isError === true)
      )
        return "rejected";
      return "ok";
    },
    error: () => (disconnected() ? "disconnected" : "unknown"),
  });
}
