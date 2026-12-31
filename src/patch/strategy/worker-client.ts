import { Worker } from "node:worker_threads";

import { currentConfig } from "../../config";
import {
  isNativePackLanguage,
  nativeGrammarSet,
} from "../../intelligence/parser/native-pack-selection.ts";
import {
  createNativeProcess,
  isEmbeddedBunExecutable,
} from "../../intelligence/parser/native-process.ts";
import {
  defaultLanguageRegistry,
  type DynamicGrammarManifest,
} from "../../intelligence/parser/registry.ts";
import { currentWorkspace } from "../../intelligence/workspace/index.ts";
import {
  localReporter,
  localPath,
  localFailure,
} from "../../runtime/debug-log";
import { markFailure } from "../../runtime/failure-origin";
import type { PatchStrategyName } from "../../runtime/file-capabilities.ts";
import {
  type Outcome,
  queuePressureWorker,
  withPressurePhase,
} from "../../runtime/pressure.ts";
import type {
  PatchStrategyContext,
  PreparedStrategyPatch,
  WorkerInput,
} from "../strategy.ts";

interface PreparationWorker {
  once(event: "error", callback: (error: Error) => void): unknown;
  once(event: "exit", callback: () => void): unknown;
  once(event: "message", callback: (value: unknown) => void): unknown;
  postMessage(message: unknown): void;
  terminate(): Promise<number>;
  unref(): void;
}

interface Task {
  report?: ReturnType<typeof localReporter>;
  workerId?: string;
  bytes: number;
  cleanup(): void;
  context: WorkerInput;
  leavePressureQueue?: (outcome: Outcome) => void;
  manifest?: DynamicGrammarManifest;
  packs?: ReturnType<typeof nativeGrammarSet>;
  reject(error: Error): void;
  resolve(patch: PreparedStrategyPatch): void;
  settled: boolean;
  strategy: PatchStrategyName;
  worker?: PreparationWorker;
}

interface WorkerOptions {
  maxBytes?: number;
  maxPending?: number;
  maxWorkers?: number;
  timeoutMs?: number;
  workerFactory?: (url: URL) => Worker;
  workerUrl?: URL;
}

function failure(code: string, message: string, cause?: unknown): Error {
  // These are client notifications, not stack locations in the worker.
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.stack = undefined;
  return markFailure(
    Object.assign(error, {
      code,
      details: { stage: "worker" },
      retryable: true,
    }),
    "patch.worker",
  );
}

/** Snapshot the selected fields, not the runtime, SQL policy or enclosing request. */
export function prepareInput(
  context: PatchStrategyContext,
  strategy: PatchStrategyName,
): WorkerInput {
  const { patch, aiderMatchers } = context.capabilities.effective;
  return {
    original: context.original,
    language: context.language,
    capabilities: {
      effective: { patch: [...patch], aiderMatchers: [...aiderMatchers] },
    },
    ...(strategy === "unified_diff"
      ? {
          filePath: context.filePath,
          target: context.target,
          unifiedDiff: context.unifiedDiff,
        }
      : {}),
    ...(strategy === "ast" && context.astRules.length
      ? {
          astRules: context.astRules.map(
            ({ pattern, fix, expectedMatches }) => ({
              pattern,
              fix,
              expectedMatches,
            }),
          ),
        }
      : {}),
    ...(strategy === "aider_block" && context.aiderBlocks.length
      ? {
          aiderBlocks: context.aiderBlocks.map(({ search, replace }) => ({
            search,
            replace,
          })),
        }
      : {}),
  };
}

/** Preparation is read-only; only the owning runtime can publish its result. */
export class PatchPreparationPool {
  private readonly queue: Task[] = [];
  private readonly active = new Set<Task>();
  private readonly sourceWaiters = new Set<() => void>();
  private sourceLanes = 0;
  private bytes = 0;
  private pending = 0;

  constructor(private readonly options: WorkerOptions = {}) {}

  // Hold a lane from capture through private staging. Waiters own requests,
  // never decoded originals. Worker retirement still owns the worker slot.
  async withSourceLane<T>(
    signal: AbortSignal | undefined,
    materialize: () => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) throw failure("aborted", "Patch preparation aborted");
    if (
      this.sourceWaiters.size + this.sourceLanes >=
      (this.options.maxPending ?? 128)
    )
      throw failure("patch_queue_full", "Patch preparation capacity exceeded");
    if (this.sourceLanes < (this.options.maxWorkers ?? 4)) this.sourceLanes++;
    else
      await new Promise<void>((resolve, reject) => {
        const leave = queuePressureWorker(0);
        const finish = (error?: Error) => {
          if (!this.sourceWaiters.delete(ready)) return;
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          leave?.(error ? "rejected" : "ok");
          if (error) reject(error);
          else resolve();
        };
        const ready = () => finish();
        const abort = () =>
          finish(failure("aborted", "Patch preparation aborted"));
        const timer = setTimeout(
          () => finish(failure("patch_timeout", "Patch preparation timed out")),
          this.options.timeoutMs ?? 30_000,
        );
        this.sourceWaiters.add(ready);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
      });
    try {
      if (signal?.aborted)
        throw failure("aborted", "Patch preparation aborted");
      return await materialize();
    } finally {
      const next = this.sourceWaiters.values().next().value;
      if (next) next();
      else this.sourceLanes--;
    }
  }

  prepare(
    strategy: PatchStrategyName,
    context: PatchStrategyContext,
  ): Promise<PreparedStrategyPatch> {
    if (context.signal?.aborted)
      return Promise.reject(failure("aborted", "Patch preparation aborted"));
    let snapshot: WorkerInput;
    let manifest: DynamicGrammarManifest | undefined;
    if (
      (context.aiderBlocks.length && context.astRules.length) ||
      (strategy === "unified_diff" &&
        (context.aiderBlocks.length || context.astRules.length)) ||
      (context.unifiedDiff !== undefined && strategy !== "unified_diff")
    )
      return Promise.reject(
        Object.assign(
          new Error(
            `patchStrategy '${strategy}' requires only its selected operations`,
          ),
          { code: "patch_strategy_arguments", retryable: true },
        ),
      );
    try {
      snapshot = prepareInput(context, strategy);
      manifest =
        strategy === "ast"
          ? defaultLanguageRegistry.dynamicManifest()
          : undefined;
    } catch (cause) {
      return Promise.reject(
        failure(
          "patch_worker_start",
          "Patch preparation request could not be projected",
          cause,
        ),
      );
    }
    const { original, ...selected } = snapshot;
    const bytes =
      Buffer.byteLength(original) + Buffer.byteLength(JSON.stringify(selected));
    const { signal, filePath } = context;
    return withPressurePhase(
      "file_patch",
      "prepare",
      () => this.enqueue(strategy, snapshot, bytes, filePath, signal, manifest),
      { bytes },
    );
  }

  private enqueue(
    strategy: PatchStrategyName,
    snapshot: WorkerInput,
    bytes: number,
    filePath: string,
    signal?: AbortSignal,
    manifest?: DynamicGrammarManifest,
  ): Promise<PreparedStrategyPatch> {
    if (
      this.pending >= (this.options.maxPending ?? 128) ||
      this.bytes + bytes > (this.options.maxBytes ?? 128 * 1024 * 1024)
    )
      return Promise.reject(
        failure("patch_queue_full", "Patch preparation capacity exceeded"),
      );
    return new Promise((resolve, reject) => {
      this.bytes += bytes;
      this.pending++;
      const abort = () =>
        this.settle(task, failure("aborted", "Patch preparation aborted"));
      const timer = setTimeout(
        () =>
          this.settle(
            task,
            failure("patch_timeout", "Patch preparation timed out"),
          ),
        this.options.timeoutMs ?? 30_000,
      );
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      };
      const report = localReporter();
      const task: Task = {
        report,
        workerId: report ? crypto.randomUUID() : undefined,
        bytes,
        cleanup,
        context: snapshot,
        manifest,
        reject,
        resolve,
        settled: false,
        strategy,
      };
      const language = snapshot.language;
      if (
        strategy === "ast" &&
        language &&
        isNativePackLanguage(language) &&
        !this.options.workerFactory
      ) {
        const checkoutRoot = currentWorkspace()?.checkoutRoot;
        task.packs = currentConfig().then((config) =>
          nativeGrammarSet(
            [language],
            config,
            checkoutRoot ?? config.projectRoot,
            {
              signal,
            },
          ),
        );
        void task.packs.catch(() => {});
      }
      signal?.addEventListener("abort", abort, { once: true });
      this.queue.push(task);
      report?.({
        event: "worker",
        phase: "queued",
        worker: task.workerId,
        path: localPath(filePath),
        strategy,
        bytes,
        queued: this.queue.length,
      });
      task.leavePressureQueue = queuePressureWorker(bytes);
      if (signal?.aborted) abort();
      this.dispatch();
    });
  }

  private release(task: Task): void {
    this.active.delete(task);
    this.bytes -= task.bytes;
    this.pending--;
    this.dispatch();
  }

  private settle(
    task: Task,
    error?: Error,
    patch?: PreparedStrategyPatch,
  ): void {
    if (task.settled) return;
    task.settled = true;
    task.cleanup();
    if (error) markFailure(error, "patch.worker");
    task.report?.({
      event: "worker",
      phase: "settled",
      worker: task.workerId,
      outcome: error ? "rejected" : "ok",
      ...(error ? localFailure(error) : {}),
    });
    if (error) task.reject(error);
    else task.resolve(patch!);
    const queued = this.queue.indexOf(task);
    if (queued >= 0) {
      this.queue.splice(queued, 1);
      task.leavePressureQueue?.("rejected");
    }
    if (task.worker) {
      // Quarantine native work until its thread is actually gone.
      void Promise.resolve()
        .then(() => task.worker!.terminate())
        .then(
          () => this.release(task),
          () => {},
        );
    } else this.release(task);
  }

  private dispatch(): void {
    while (
      this.queue.length &&
      this.active.size < (this.options.maxWorkers ?? 4)
    ) {
      const task = this.queue.shift()!;
      task.leavePressureQueue?.("ok");
      if (task.settled) continue;
      this.active.add(task);
      task.report?.({
        event: "worker",
        phase: "start",
        worker: task.workerId,
        queued: this.queue.length,
      });
      void this.start(task);
    }
  }

  private async start(task: Task): Promise<void> {
    let packs: Awaited<Task["packs"]>;
    try {
      packs = task.packs ? await task.packs : undefined;
    } catch (cause) {
      this.settle(
        task,
        cause instanceof Error && "code" in cause
          ? cause
          : Object.assign(
              new Error(
                cause instanceof Error ? cause.message : String(cause),
                {
                  cause,
                },
              ),
              cause,
              { code: "patch_pack_selection", retryable: false },
            ),
      );
      return;
    }
    if (task.settled) return;
    try {
      const workerUrl =
        this.options.workerUrl ?? new URL("./worker.ts", import.meta.url);
      const worker: PreparationWorker =
        packs || (!this.options.workerFactory && isEmbeddedBunExecutable())
          ? createNativeProcess(workerUrl, "patch")
          : (this.options.workerFactory ?? ((url) => new Worker(url)))(
              workerUrl,
            );
      task.worker = worker;
      worker.unref();
      worker.once("error", (cause) =>
        this.settle(
          task,
          failure(
            "patch_worker_error",
            "Patch preparation worker failed",
            cause,
          ),
        ),
      );
      worker.once("exit", () =>
        this.settle(
          task,
          failure("patch_worker_exit", "Patch preparation worker exited"),
        ),
      );
      worker.once("message", (value: unknown) => {
        const result = value as {
          ok?: unknown;
          patch?: PreparedStrategyPatch;
          error?: Record<string, unknown>;
        } | null;
        if (
          result?.ok === true &&
          typeof result.patch?.candidate === "string" &&
          result.patch.metadata?.strategy === task.strategy &&
          Number.isSafeInteger(result.patch.metadata.operations)
        ) {
          this.settle(task, undefined, result.patch);
        } else if (
          result?.ok === false &&
          typeof result.error?.message === "string"
        ) {
          const options =
            result.error.cause === undefined
              ? undefined
              : { cause: result.error.cause };
          const error =
            result.error.name === "TypeError"
              ? new TypeError(result.error.message, options)
              : new Error(result.error.message, options);
          if (typeof result.error.name === "string")
            error.name = result.error.name;
          // Do not mistake the reconstruction site for the failing worker.
          error.stack =
            typeof result.error.stack === "string"
              ? result.error.stack.slice(0, 32768)
              : undefined;
          const { code, details, retryable, suggestedNextCall } = result.error;
          this.settle(
            task,
            Object.assign(error, {
              code:
                typeof code === "string" && code ? code : "patch_worker_error",
              details: {
                ...(details && typeof details === "object" ? details : {}),
                stage: "worker",
              },
              retryable: typeof retryable === "boolean" ? retryable : false,
              ...(typeof suggestedNextCall === "string"
                ? { suggestedNextCall }
                : {}),
            }),
          );
        } else
          this.settle(
            task,
            failure(
              "patch_worker_protocol",
              "Patch preparation worker returned an invalid response",
            ),
          );
      });
      worker.postMessage({
        context: task.context,
        strategy: task.strategy,
        manifest: task.manifest,
        ...(packs ? { packs } : {}),
      });
    } catch (cause) {
      this.settle(
        task,
        cause instanceof Error && "code" in cause
          ? cause
          : failure(
              "patch_worker_start",
              "Patch preparation worker could not start",
              cause,
            ),
      );
    }
  }
}

export const patchPreparationPool = new PatchPreparationPool();

export function preparePatchIsolated(
  strategy: PatchStrategyName,
  context: PatchStrategyContext,
): Promise<PreparedStrategyPatch> {
  return patchPreparationPool.prepare(strategy, context);
}
