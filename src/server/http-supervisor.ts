import { languagePackHostPolicy } from "../config/language-packs";
import { httpEndpoint } from "../installer/transport";
import { isEmbeddedBunExecutable } from "../intelligence/parser/native-process";
import type { DebugLog } from "../runtime/debug-log";
import {
  createPressureHeartbeat,
  enableRuntimePressure,
  type PressureHeartbeat,
} from "../runtime/pressure";
import { PROCESS_SIGNALS } from "../runtime/signals";
import { HTTP_STARTUP_MS, waitForService } from "./http-readiness";

export interface HealthPolicy {
  startupMs: number;
  heartbeatMs: number;
  staleMs: number;
  graceMs: number;
}

// Provisional for opt-in trials only. Do not enable in default service plans
// before qualification against platform startup and sustained event-loop lag.
const trial: HealthPolicy = {
  startupMs: HTTP_STARTUP_MS,
  heartbeatMs: 1000,
  staleMs: 30_000,
  graceMs: 5000,
};

export interface HealthState {
  startedMs: number;
  readyMs?: number;
  lastHeartbeatMs: number;
  rssBytes?: number;
  stopping: boolean;
}

export function decideHealth(
  state: HealthState,
  nowMs: number,
  policy: HealthPolicy,
) {
  if (state.stopping) return "wait";
  if (state.readyMs === undefined)
    return nowMs - state.startedMs >= policy.startupMs ? "retire" : "wait";
  return nowMs - state.lastHeartbeatMs >= policy.staleMs ? "retire" : "ready";
}

type Options = {
  host?: string;
  port?: number;
  debug?: boolean;
  log?: DebugLog;
};
type Message = PressureHeartbeat | { type: "listening"; url: string };
type Child = Pick<
  Bun.Subprocess,
  "exitCode" | "signalCode" | "pid" | "exited" | "kill" | "send"
>;
export interface SupervisorRuntime {
  now(): number;
  start(options: Options, onMessage: (message: Message) => void): Child;
  rss(pid: number): Promise<number | undefined>;
  schedule(ms: number, callback: () => void): () => void;
  policy?: HealthPolicy;
  listen?(stop: () => void): () => void;
  log?(message: string): void;
  probe?(url: string, timeoutMs: number, signal: AbortSignal): Promise<void>;
}

function listen(stop: () => void) {
  for (const signal of PROCESS_SIGNALS) process.on(signal, stop);
  return () => {
    for (const signal of PROCESS_SIGNALS) process.off(signal, stop);
  };
}

const system: SupervisorRuntime = {
  now: () => performance.now(),
  start({ host, port, debug }, onMessage) {
    const policy = languagePackHostPolicy();
    return Bun.spawn(
      [
        process.execPath,
        ...(isEmbeddedBunExecutable() ? [] : ["--no-env-file", Bun.main]),
        "--ast-mcp-internal-http-child",
        "--transport",
        "http",
        ...(debug ? ["--debug"] : []),
        ...(host === undefined ? [] : ["--host", host]),
        ...(port === undefined ? [] : ["--port", String(port)]),
        ...(policy.allowDownload ? ["--allow-language-pack-downloads"] : []),
        ...(policy.allowProject ? ["--allow-project-language-packs"] : []),
      ],
      {
        ipc: onMessage,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      },
    );
  },
  async rss(pid) {
    if (process.platform !== "darwin" && process.platform !== "linux") return;
    // ps reports KiB. Its deadline is independent of child health evaluation.
    const ps = Bun.spawn(["/bin/ps", "-o", "rss=", "-p", String(pid)], {
      stdin: "ignore",
      stderr: "ignore",
      stdout: "pipe",
      timeout: 1000,
      killSignal: "SIGKILL",
    });
    const [status, output] = await Promise.all([ps.exited, ps.stdout.text()]);
    const kib = Number(output.trim());
    if (status === 0 && Number.isSafeInteger(kib) && kib > 0) return kib * 1024;
  },
  schedule(ms, callback) {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
};

export async function superviseHttp(
  options: Options,
  runtime: SupervisorRuntime = system,
): Promise<number> {
  const policy = runtime.policy ?? trial;
  const log =
    runtime.log ?? ((message: string) => process.stderr.write(message + "\n"));
  const probe = runtime.probe ?? waitForService;
  const startedMs = runtime.now();
  const state: HealthState = {
    startedMs,
    lastHeartbeatMs: startedMs,
    stopping: false,
  };
  const startupDeadline = startedMs + policy.startupMs;
  const controller = new AbortController();
  let latest: PressureHeartbeat | undefined;
  let endpoint: string | undefined;
  let negotiated = false;
  let sampling = false;
  let peakRssBytes = 0;
  let gracefulStop = false;
  let cancel: (() => void) | undefined;
  const child = runtime.start(options, receive);
  const running = () => child.exitCode === null && child.signalCode === null;

  function recordRss(bytes?: number) {
    if (bytes === undefined || state.stopping) return;
    state.rssBytes = bytes;
    peakRssBytes = Math.max(peakRssBytes, bytes);
  }

  function evidence(
    event: "child_exit" | "child_stop",
    outcome?: string,
    status?: number,
  ) {
    options.log?.write({
      event,
      outcome,
      status,
      childPid: child.pid,
      heartbeat: latest?.id,
      progress: latest?.sample,
      rss: state.rssBytes,
      peakRss: peakRssBytes,
    });
  }
  function stop(reason?: string) {
    if (state.stopping) return;
    state.stopping = true;
    cancel?.();
    controller.abort();
    evidence("child_stop", reason ?? "signal");
    if (reason)
      log(
        `ast-mcp: HTTP child ${reason} ${JSON.stringify({ pid: child.pid, rssBytes: state.rssBytes, peakRssBytes, latest })}`,
      );
    if (!running()) return;
    gracefulStop = reason === undefined;
    child.kill("SIGTERM");
    cancel = runtime.schedule(policy.graceMs, () => {
      if (!running()) return;
      gracefulStop = false;
      child.kill("SIGKILL");
    });
  }

  function checkReady() {
    if (state.stopping || state.readyMs !== undefined || !negotiated || !latest)
      return;
    const now = runtime.now();
    if (now >= startupDeadline) return stop("startup timeout");
    if (now - state.lastHeartbeatMs >= policy.staleMs) return;
    state.readyMs = now;
    log(`ast-mcp: listening on ${endpoint}`);
  }

  function receive(message: Message) {
    if (state.stopping) return;
    const now = runtime.now();
    if (decideHealth(state, now, policy) === "retire")
      return stop(state.readyMs === undefined ? "startup timeout" : "stalled");
    if (message.type === "listening" && !endpoint) {
      endpoint = message.url;
      void probe(endpoint, startupDeadline - now, controller.signal).then(
        () => {
          negotiated = true;
          checkReady();
        },
        () => stop("initialize failed"),
      );
    } else if (
      message.type === "pressure-heartbeat" &&
      message.id > (latest?.id ?? 0)
    ) {
      latest = message;
      recordRss(message.sample?.rss);
      state.lastHeartbeatMs = now;
      try {
        child.send({ type: "ack", id: message.id });
      } catch {
        return stop("IPC disconnected");
      }
      checkReady();
    }
  }

  function tick() {
    if (state.stopping) return;
    if ("connected" in child && child.connected === false)
      return stop("IPC disconnected");
    const now = runtime.now();
    const decision = decideHealth(state, now, policy);
    if (decision === "retire")
      return stop(state.readyMs === undefined ? "startup timeout" : "stalled");
    const deadline =
      decision === "ready"
        ? state.lastHeartbeatMs + policy.staleMs
        : startupDeadline;
    cancel = runtime.schedule(
      Math.min(policy.heartbeatMs, deadline - now),
      tick,
    );
    // Only pay for an external measurement when the child misses pulses.
    if (sampling || now - state.lastHeartbeatMs < 2 * policy.heartbeatMs)
      return;
    sampling = true;
    void runtime
      .rss(child.pid)
      .then(recordRss, () => {})
      .finally(() => {
        sampling = false;
      });
  }

  const release = (runtime.listen ?? listen)(() => stop());
  try {
    tick();
    const status = await child.exited;
    evidence(
      "child_exit",
      child.signalCode === null ? undefined : String(child.signalCode),
      status,
    );
    if (!state.stopping)
      log(`ast-mcp: HTTP child exited with status ${status}`);
    return status || (gracefulStop && child.signalCode === null ? 0 : 1);
  } finally {
    state.stopping = true;
    cancel?.();
    controller.abort();
    release();
  }
}

// An unrelated IPC host must not receive diagnostics or own shutdown.
export function attachSupervisedHttp(
  server: {
    url: URL;
    close(): Promise<void>;
  },
  debug?: DebugLog,
) {
  const heartbeat = createPressureHeartbeat((message) =>
    process.send!(message),
  );
  const pressure = enableRuntimePressure(
    heartbeat.publish,
    undefined,
    undefined,
    debug,
  );
  const timer = setInterval(heartbeat.pulse, trial.heartbeatMs);
  const acknowledge = (message: unknown) => {
    if (
      message &&
      typeof message === "object" &&
      "type" in message &&
      message.type === "ack" &&
      "id" in message &&
      typeof message.id === "number"
    )
      heartbeat.acknowledge(message.id);
  };
  process.on("message", acknowledge);
  const disconnect = () => {
    clearInterval(timer);
    process.off("message", acknowledge);
    heartbeat.close();
    pressure.close();
    const deadline = setTimeout(() => process.exit(1), trial.graceMs);
    void server.close().finally(() => {
      clearTimeout(deadline);
      process.exit(1);
    });
  };
  if (!process.connected) return disconnect();
  process.once("disconnect", disconnect);
  const endpoint = httpEndpoint(
    server.url.hostname,
    Number(server.url.port || 80),
  );
  process.send!({ type: "listening", url: endpoint.url });
  heartbeat.pulse();
}
