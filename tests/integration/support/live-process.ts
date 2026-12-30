import {
  commandForPlatform,
  isSubprocessRunning,
  terminateProcessTree,
} from "../../../src/runtime/subprocess";

type PipeSubprocess = Bun.Subprocess<"pipe", "pipe", "pipe">;

interface LiveProcessOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  ipc?: (message: unknown) => void;
}

const diagnosticLimit = 32_768;

class OutputHistory {
  private prefix = "";
  private tail = "";
  private omitted = false;
  readonly observers = new Set<(value: string) => void>();

  append(chunk: string) {
    // Inspect the previous suffix and complete incoming record before eviction.
    if (this.observers.size) {
      const value =
        (this.omitted ? this.tail : this.prefix + this.tail) + chunk;
      for (const observe of this.observers) observe(value);
    }
    const remaining = diagnosticLimit - this.prefix.length;
    this.prefix += chunk.slice(0, remaining);
    const next = this.tail + chunk.slice(remaining);
    this.omitted ||= next.length > diagnosticLimit;
    this.tail = next.slice(-diagnosticLimit);
  }

  match(pattern: RegExp) {
    if (!this.omitted) return (this.prefix + this.tail).match(pattern);
    return this.prefix.match(pattern) ?? this.tail.match(pattern);
  }

  toString() {
    return (this.prefix + (this.omitted ? "\n…\n" : "") + this.tail).trim();
  }
}

function capturedOutput(stdout: OutputHistory, stderr: OutputHistory) {
  const output = [
    stdout.toString() && `stdout:\n${stdout}`,
    stderr.toString() && `stderr:\n${stderr}`,
  ]
    .filter(Boolean)
    .join("\n");
  return output || "no process output";
}

interface StreamState {
  closed: boolean;
  failure?: { reason: unknown };
}

async function drain(
  stream: ReadableStream<Uint8Array>,
  append: (chunk: string) => void,
  state: StreamState,
  notify: () => void,
) {
  const decoder = new TextDecoder();
  try {
    for await (const chunk of stream) {
      append(decoder.decode(chunk, { stream: true }));
      notify();
    }
    append(decoder.decode());
  } catch (error) {
    state.failure = { reason: error };
    throw error;
  } finally {
    state.closed = true;
    notify();
  }
}

export interface LiveProcess {
  diagnostics(): string;
  process: PipeSubprocess;
  readStdoutLine(timeoutMs?: number): Promise<string>;
  stop(): Promise<void>;
  waitForExit(timeoutMs?: number): Promise<number>;
  waitForStderr(pattern: RegExp, timeoutMs?: number): Promise<RegExpMatchArray>;
}

export function spawnLiveProcess(
  command: string,
  args: string[],
  options: LiveProcessOptions = {},
): LiveProcess {
  const platformCommand = commandForPlatform(command, args);
  const processHandle = Bun.spawn(
    [platformCommand.command, ...platformCommand.args],
    {
      cwd: options.cwd,
      detached: process.platform !== "win32",
      env: options.env,
      ipc: options.ipc,
      stderr: "pipe",
      stdin: "pipe",
      stdout: "pipe",
      windowsVerbatimArguments: platformCommand.windowsVerbatimArguments,
    },
  );
  const changes = new Set<() => void>();
  const notify = () => {
    for (const change of changes) change();
  };
  let processExitCode: number | undefined;
  void processHandle.exited.then((code) => {
    processExitCode = code;
    notify();
  });
  const stdout = new OutputHistory();
  const stderr = new OutputHistory();
  const stdoutState: StreamState = { closed: false };
  const stderrState: StreamState = { closed: false };
  let unread = "";
  let scanned = 0;
  const stdoutDrain = drain(
    processHandle.stdout,
    (chunk) => {
      stdout.append(chunk);
      if (unread.length + chunk.length > 16 * 1024 ** 2)
        throw new Error("Unread stdout exceeded the process capture limit");
      unread += chunk;
    },
    stdoutState,
    notify,
  );
  const stderrDrain = drain(
    processHandle.stderr,
    (chunk) => stderr.append(chunk),
    stderrState,
    notify,
  );
  const outputSettled = Promise.allSettled([stdoutDrain, stderrDrain]);
  const outputDrained = outputSettled.then((results) => {
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  });
  // Readiness and teardown surface failures; observe early rejection meanwhile.
  void outputDrained.catch(() => undefined);
  let stopPromise: Promise<void> | undefined;
  const timeoutMs = options.timeoutMs ?? 10_000;

  async function bounded<T>(
    pending: Promise<T>,
    milliseconds: number,
    fallback: () => T,
  ): Promise<T> {
    const timeout = Promise.withResolvers<T>();
    const timer = setTimeout(() => {
      try {
        timeout.resolve(fallback());
      } catch (error) {
        timeout.reject(error);
      }
    }, milliseconds);
    try {
      return await Promise.race([pending, timeout.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function waitFor<T>(
    description: string,
    inspect: () => T | undefined,
    waitMs: number,
    stream?: { name: "stdout" | "stderr"; state: StreamState },
  ): Promise<T> {
    const controller = new AbortController();
    const operation = (async () => {
      for (;;) {
        const change = Promise.withResolvers<void>();
        const notify = () => change.resolve();
        changes.add(notify);
        try {
          const result = inspect();
          if (result !== undefined) return result;
          if (stream?.state.failure) throw stream.state.failure.reason;
          if (stream?.state.closed) {
            const reason = !isSubprocessRunning(processHandle)
              ? `the process exited with ${processHandle.signalCode ?? `code ${processHandle.exitCode}`}`
              : `${stream.name} closed`;
            throw new Error(
              `${description} failed because ${reason}: ${capturedOutput(stdout, stderr)}`,
            );
          }
          if (controller.signal.aborted) throw controller.signal.reason;
          controller.signal.addEventListener("abort", notify, { once: true });
          await change.promise;
        } finally {
          changes.delete(notify);
          controller.signal.removeEventListener("abort", notify);
        }
      }
    })();
    try {
      return await bounded(operation, waitMs, () => {
        throw new Error(
          `${description} timed out after ${waitMs}ms: ${capturedOutput(stdout, stderr)}`,
        );
      });
    } finally {
      controller.abort(new Error("Readiness wait ended"));
    }
  }

  return {
    diagnostics: () => capturedOutput(stdout, stderr),
    process: processHandle,
    async readStdoutLine(waitMs = timeoutMs) {
      return waitFor(
        "Waiting for a stdout line",
        () => {
          const newline = unread.indexOf("\n", scanned);
          if (newline < 0) {
            scanned = unread.length;
            return undefined;
          }
          const line = unread.slice(0, newline);
          unread = unread.slice(newline + 1);
          scanned = 0;
          return line;
        },
        waitMs,
        { name: "stdout", state: stdoutState },
      );
    },
    async stop() {
      stopPromise ??= (async () => {
        await terminateProcessTree(processHandle, { graceMs: 2_000 });
        const settled = await bounded(
          outputSettled.then(() => true),
          2_000,
          () => false,
        );
        // Failed readers cannot prove that inherited pipes or descendants closed.
        if (!settled || stdoutState.failure || stderrState.failure) {
          await terminateProcessTree(processHandle, { force: true });
          if (
            !settled &&
            !(await bounded(
              outputSettled.then(() => true),
              2_000,
              () => false,
            ))
          )
            throw new Error(
              `Process pipes did not close after teardown: ${capturedOutput(stdout, stderr)}`,
            );
        }
        await outputDrained;
      })();
      await stopPromise;
    },
    // Report leader exit with bounded capture grace; descendants may still own pipes.
    async waitForExit(waitMs = timeoutMs) {
      const exitCode = await waitFor(
        "Waiting for process exit",
        () => processExitCode,
        waitMs,
      );
      await bounded(outputDrained, Math.min(1_000, waitMs), () => undefined);
      return exitCode;
    },
    async waitForStderr(pattern, waitMs = timeoutMs) {
      let match = stderr.match(pattern);
      const observe = (value: string) => {
        match ??= value.match(pattern);
      };
      stderr.observers.add(observe);
      try {
        return await waitFor(
          `Waiting for stderr to match ${pattern}`,
          () => match ?? undefined,
          waitMs,
          { name: "stderr", state: stderrState },
        );
      } finally {
        stderr.observers.delete(observe);
      }
    },
  };
}

// The benchmark starts its own process group. Git can start another one.
// Discover descendants by ancestry while their parents are alive. Preserve
// observed identities across reparenting without adopting a reused PID.
function ownedProcessInventory(leader: LiveProcess["process"]) {
  const { pid } = leader;
  const identities = new Map<number, string>();
  const windows = process.platform === "win32";
  const command = windows
    ? [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ParentProcessId) 0 $($_.ProcessId) $($_.WorkingSetSize) $($_.CreationDate)" }',
      ]
    : ["/bin/ps", "-A", "-o", "ppid=,pgid=,pid=,rss=,lstart="];
  return async () => {
    const scan = Bun.spawn(command, {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      timeout: 3000,
      killSignal: "SIGKILL",
    });
    const [code, output] = await Promise.all([scan.exited, scan.stdout.text()]);
    if (code !== 0 || !output.trim())
      throw new Error("process inventory unavailable");
    const rows = output
      .trim()
      .split(/\r?\n/u)
      .map((line) => {
        const [parent, group, id, rss, ...start] = line.trim().split(/\s+/u);
        if (
          ![parent, group, id, rss].every((value) =>
            Number.isSafeInteger(Number(value)),
          )
        )
          throw new Error("invalid process inventory");
        return {
          parent: Number(parent),
          group: Number(group),
          id: Number(id),
          bytes: Number(rss) * (windows ? 1 : 1024),
          identity: start.join(" "),
        };
      });
    const owned = new Set<number>();
    const groups = new Set<number>();
    for (const row of rows) {
      if (
        row.id === pid
          ? isSubprocessRunning(leader) &&
            (!identities.has(pid) || identities.get(pid) === row.identity)
          : identities.get(row.id) === row.identity
      ) {
        owned.add(row.id);
        if (row.group > 0 && row.group === row.id) groups.add(row.group);
      }
    }
    // Never infer ownership from a missing leader's numeric group alone.
    for (let size = -1; size !== owned.size;) {
      size = owned.size;
      for (const row of rows) {
        if (row.id === pid || identities.has(row.id)) continue;
        if (owned.has(row.parent) || groups.has(row.group)) {
          owned.add(row.id);
          if (row.group > 0 && row.group === row.id) groups.add(row.group);
        }
      }
    }
    const members = rows.filter((row) => owned.has(row.id));
    for (const row of members) {
      if (!row.identity) throw new Error("missing owned process identity");
      identities.set(row.id, row.identity);
    }
    return members;
  };
}

export interface ScenarioLimits {
  maxRssBytes?: number;
  timeoutMs?: number;
}

export async function guardLiveProcess<T>(
  live: LiveProcess,
  exercise: () => Promise<T>,
  { maxRssBytes = 768 * 1024 ** 2, timeoutMs = 45_000 }: ScenarioLimits = {},
) {
  const inventory = ownedProcessInventory(live.process);
  const aborted = Promise.withResolvers<never>();
  const limit = new Error(`${timeoutMs / 1000} s scenario limit`);
  const timeout = setTimeout(() => aborted.reject(limit), timeoutMs);
  let peakRssBytes = 0;
  let floorRssBytes = 0;
  async function sample() {
    const owned = await inventory();
    const rssBytes = owned.reduce((total, row) => total + row.bytes, 0);
    peakRssBytes = Math.max(peakRssBytes, rssBytes);
    if (rssBytes > maxRssBytes)
      throw new Error(`RSS limit ${maxRssBytes} exceeded: ${rssBytes} bytes`);
    floorRssBytes = rssBytes;
  }
  let pending: Promise<void> | undefined;
  function inspect() {
    pending ??= sample()
      .catch(aborted.reject)
      .finally(() => {
        pending = undefined;
      });
  }
  const interval = setInterval(inspect, 25);
  let result: T;
  let succeeded = false;
  const orphanPids: number[] = [];
  async function reapRetained() {
    let remaining = await inventory();
    orphanPids.push(...remaining.map((row) => row.id));
    if (remaining.length) {
      // Only signal the identities just confirmed by the inventory. Do not
      // target a remembered numeric PID or a process group after reuse.
      for (const row of remaining) {
        try {
          process.kill(row.id, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      const deadline = AbortSignal.timeout(2000);
      do {
        remaining = await inventory();
      } while (remaining.length && !deadline.aborted);
      if (remaining.length)
        throw new Error(
          "unable to reap descendants: " +
            remaining.map((row) => row.id).join(","),
        );
      if (succeeded)
        throw new Error(
          "scenario retained descendants: " + orphanPids.join(","),
        );
    }
  }
  try {
    if (timeoutMs <= 0) throw limit;
    inspect();
    result = await Promise.race([exercise(), aborted.promise]);
    clearInterval(interval);
    await Promise.race([pending, aborted.promise]);
    // Track the final scan too: cleanup must not race its identity updates.
    pending = sample();
    await Promise.race([pending, aborted.promise]);
    succeeded = true;
  } finally {
    clearTimeout(timeout);
    clearInterval(interval);
    if (pending) await Promise.allSettled([pending]);
    try {
      try {
        // Capture even a just-spawned detached process before losing its PPID.
        if (!succeeded) await inventory();
      } finally {
        if (isSubprocessRunning(live.process))
          await terminateProcessTree(live.process, {
            force: !succeeded,
            graceMs: 2000,
          });
      }
    } finally {
      // A detached descendant may still own one of the leader's pipes.
      try {
        await reapRetained();
      } finally {
        await live.stop();
      }
    }
  }
  return { ...result, peakRssBytes, floorRssBytes, orphanPids };
}

export async function spawnHttpMcpProcess(
  command: string,
  args: string[],
  options: LiveProcessOptions & { host?: string | false } = {},
) {
  const hostArgs =
    options.host === false ? [] : ["--host", options.host ?? "127.0.0.1"];
  const live = spawnLiveProcess(
    command,
    [...args, "--transport", "http", ...hostArgs, "--port", "0"],
    options,
  );
  try {
    const match = await live.waitForStderr(
      /ast-mcp: listening on (https?:\/\/\S+\/mcp)\s/u,
    );
    return { ...live, url: new URL(match[1] as string) };
  } catch (error) {
    await live.stop();
    throw error;
  }
}
