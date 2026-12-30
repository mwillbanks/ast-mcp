import { collectBytes } from "./bounded-bytes.ts";

export { commandForPlatform } from "./binary-resolution";
// fallow-ignore-next-line unused-type -- Preserve the existing public subprocess type export.
export type { PlatformCommand } from "./binary-resolution";

export interface ManagedSubprocess {
  exitCode: number | null;
  signalCode?: Bun.Subprocess["signalCode"];
  exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
  pid: number;
}

// Bun leaves exitCode null when a signal terminates the process.
export function isSubprocessRunning(child: ManagedSubprocess) {
  return child.exitCode === null && child.signalCode == null;
}

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** Pipe EOF does not imply process completion. Keep exit under the same deadline. */
export function waitForChildExit(
  child: Pick<ManagedSubprocess, "exited">,
  signal: AbortSignal,
): Promise<number> {
  return waitForSubprocessIO(child.exited, signal);
}

/** An uncooperative pipe consumer must not outlive the caller's wait budget. */
export async function waitForSubprocessIO<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const interrupted = Promise.withResolvers<never>();
  const abort = () => interrupted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) abort();
    return await Promise.race([interrupted.promise, work]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function readSubprocessOutput(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  stop: () => Promise<void>,
  fatalUtf8 = false,
) {
  const bytes = await collectBytes(stream, {
    signal,
    limit: MAX_OUTPUT_BYTES,
    overflow: () =>
      new Error(`command output exceeded ${MAX_OUTPUT_BYTES} bytes`),
    abortProducer: () => {
      void stop().catch(() => {});
    },
  });
  return new TextDecoder("utf-8", {
    fatal: fatalUtf8,
    ignoreBOM: fatalUtf8,
  }).decode(bytes);
}

/** Both pipes and the owning command share a single termination attempt. */
export function processStopper(child: ManagedSubprocess) {
  let pending: Promise<void> | undefined;
  return () => (pending ??= terminateProcessTree(child, { force: true }));
}

async function settledWithin(
  processHandle: ManagedSubprocess,
  timeoutMs: number,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      processHandle.exited.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function signalPosixProcessTree(
  processHandle: ManagedSubprocess,
  signal: "SIGKILL" | "SIGTERM",
) {
  try {
    process.kill(-processHandle.pid, signal);
  } catch {
    if (isSubprocessRunning(processHandle)) processHandle.kill(signal);
  }
}

/**
 * Preserve graceful shutdown unless forced.
 * Opt in to POSIX group cleanup when inherited pipes outlive their leader.
 * Never target a Windows PID after confirmed exit because its identity can change.
 */
export async function terminateProcessTree(
  processHandle: ManagedSubprocess,
  options: {
    ensureDescendantsExit?: boolean;
    force?: boolean;
    graceMs?: number;
    platform?: NodeJS.Platform;
  } = {},
) {
  const platform = options.platform ?? process.platform;
  if (
    !isSubprocessRunning(processHandle) &&
    (platform === "win32" || (!options.force && !options.ensureDescendantsExit))
  )
    return;
  const graceMs = options.graceMs ?? 500;
  if (platform === "win32") {
    try {
      const taskkill = Bun.spawn(
        ["taskkill.exe", "/PID", String(processHandle.pid), "/T", "/F"],
        { stderr: "ignore", stdin: "ignore", stdout: "ignore" },
      );
      const taskkillSettled = await settledWithin(taskkill, graceMs);
      if (!taskkillSettled && isSubprocessRunning(taskkill)) taskkill.kill();
    } catch {
      if (isSubprocessRunning(processHandle)) processHandle.kill();
    }
    if (
      !(await settledWithin(processHandle, graceMs)) &&
      isSubprocessRunning(processHandle)
    )
      processHandle.kill();
    await settledWithin(processHandle, graceMs);
    return;
  }
  if (
    options.force ||
    (options.ensureDescendantsExit && !isSubprocessRunning(processHandle))
  ) {
    signalPosixProcessTree(processHandle, "SIGKILL");
    await settledWithin(processHandle, graceMs);
    return;
  }
  signalPosixProcessTree(processHandle, "SIGTERM");
  const stopped = await settledWithin(processHandle, graceMs);
  if (
    !options.ensureDescendantsExit &&
    (stopped || !isSubprocessRunning(processHandle))
  )
    return;
  signalPosixProcessTree(processHandle, "SIGKILL");
  await settledWithin(processHandle, graceMs);
}
