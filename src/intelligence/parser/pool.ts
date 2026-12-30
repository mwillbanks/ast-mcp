import { availableParallelism } from "node:os";

import { currentConfig, type ResolvedConfig } from "../../config";
import { currentWorkspace } from "../workspace/index.ts";
import { sha256 } from "./coordinates.ts";
import {
  isNativePackLanguage,
  type NativeGrammarSet,
  nativeGrammarSet,
} from "./native-pack-selection.ts";
import {
  createNativeProcessTransport,
  isEmbeddedBunExecutable,
} from "./native-process.ts";
import {
  type DynamicGrammarManifest,
  snapshotDynamicGrammarManifest,
} from "./registry.ts";
import { createParserTransport } from "./transport.ts";
import {
  ParserError,
  type ParseSourceRequest,
  type SerializedParserError,
  type SyntaxFacts,
} from "./types.ts";

export type ParserWorkerFactory = (workerUrl: string) => Worker;

export interface ParserPoolOptions {
  defaultTimeoutMs?: number;
  dynamicGrammarManifest?: DynamicGrammarManifest;
  maxNodesPerJob?: number;
  maxOutstandingBytes?: number;
  maxParseCacheBytes?: number;
  maxParseCacheEntries?: number;
  maxSourceBytes?: number;
  maxWorkers?: number;
  minWorkers?: number;
  nativePackContext?: { config: ResolvedConfig; checkoutRoot: string };
  queueLimit?: number;
  workerFactory?: ParserWorkerFactory;
  workerUrl?: string;
}

export interface ParserJobOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface WorkerResultResponse {
  error?: SerializedParserError;
  facts?: SyntaxFacts;
  id: number;
  ok: boolean;
  type: "result";
}

interface WorkerReadyResponse {
  error?: SerializedParserError;
  ok: boolean;
  type: "ready";
}

type WorkerResponse = WorkerReadyResponse | WorkerResultResponse;

interface QueuedJob {
  abortHandler?: () => void;
  bytes: number;
  cacheKey?: string;
  id: number;
  packs?: NativeGrammarSet;
  reject: (error: ParserError) => void;
  request: ParseSourceRequest;
  resolve: (facts: SyntaxFacts) => void;
  signal?: AbortSignal;
  timer: ReturnType<typeof setTimeout>;
}

interface WorkerSlot {
  grammar?: string;
  jobId: number | null;
  ready: boolean;
  worker: Worker;
}

interface ParseCacheEntry {
  bytes: number;
  facts: SyntaxFacts;
}

export interface ParserPoolStats {
  active: number;
  cache: {
    bytes: number;
    entries: number;
    evictions: number;
    hits: number;
    misses: number;
  };
  outstandingBytes: number;
  queued: number;
  state: "open" | "closing" | "closed";
  workers: number;
}

const parserError = (
  code: SerializedParserError["code"],
  message: string,
  retryable: boolean,
): ParserError => new ParserError({ code, message, retryable });

export class ParserWorkerPool {
  readonly #minWorkers: number;
  readonly #maxWorkers: number;
  readonly #queueLimit: number;
  readonly #maxNodesPerJob: number;
  readonly #maxSourceBytes: number;
  readonly #maxOutstandingBytes: number;
  readonly #maxParseCacheBytes: number;
  readonly #maxParseCacheEntries: number;
  readonly #defaultTimeoutMs: number;
  readonly #dynamicGrammarManifest?: DynamicGrammarManifest;
  readonly #workers: WorkerSlot[] = [];
  readonly #retirements = new Set<Promise<void>>();
  readonly #workerFactory: ParserWorkerFactory;
  readonly #usesDefaultTransport: boolean;
  readonly #nativePackContext?: ParserPoolOptions["nativePackContext"];
  readonly #workerUrl: string;
  readonly #pending: QueuedJob[] = [];
  readonly #jobs = new Map<number, QueuedJob>();
  readonly #drainWaiters: Array<() => void> = [];
  readonly #parseCache = new Map<string, ParseCacheEntry>();
  #cacheBytes = 0;
  #cacheEvictions = 0;
  #cacheHits = 0;
  #cacheMisses = 0;
  #nextJobId = 1;
  #outstandingBytes = 0;
  #state: "open" | "closing" | "closed" = "open";

  constructor(options: ParserPoolOptions = {}) {
    const adaptiveMaximum = Math.max(
      1,
      Math.min(4, availableParallelism() - 1),
    );
    this.#maxWorkers = options.maxWorkers ?? adaptiveMaximum;
    this.#minWorkers = options.minWorkers ?? 1;
    this.#queueLimit = options.queueLimit ?? 128;
    this.#maxNodesPerJob = options.maxNodesPerJob ?? 100_000;
    this.#maxSourceBytes = options.maxSourceBytes ?? 2 * 1024 * 1024;
    this.#maxOutstandingBytes = options.maxOutstandingBytes ?? 16 * 1024 * 1024;
    this.#maxParseCacheBytes = options.maxParseCacheBytes ?? 8 * 1024 * 1024;
    this.#maxParseCacheEntries = options.maxParseCacheEntries ?? 64;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.#dynamicGrammarManifest = options.dynamicGrammarManifest
      ? snapshotDynamicGrammarManifest(options.dynamicGrammarManifest)
      : undefined;
    this.#workerFactory = options.workerFactory ?? createParserTransport;
    this.#usesDefaultTransport = options.workerFactory === undefined;
    this.#nativePackContext = options.nativePackContext;
    this.#workerUrl =
      options.workerUrl ?? new URL("./worker.ts", import.meta.url).href;
    if (
      !Number.isInteger(this.#minWorkers) ||
      !Number.isInteger(this.#maxWorkers) ||
      this.#minWorkers < 0 ||
      this.#maxWorkers < 1 ||
      this.#minWorkers > this.#maxWorkers
    ) {
      throw new TypeError("Parser worker bounds are invalid");
    }
    if (
      !Number.isInteger(this.#queueLimit) ||
      this.#queueLimit < 1 ||
      !Number.isInteger(this.#maxNodesPerJob) ||
      this.#maxNodesPerJob < 1 ||
      !Number.isInteger(this.#maxSourceBytes) ||
      this.#maxSourceBytes < 1 ||
      !Number.isInteger(this.#maxOutstandingBytes) ||
      this.#maxOutstandingBytes < this.#maxSourceBytes ||
      !Number.isInteger(this.#maxParseCacheBytes) ||
      this.#maxParseCacheBytes < 0 ||
      !Number.isInteger(this.#maxParseCacheEntries) ||
      this.#maxParseCacheEntries < 0 ||
      !Number.isInteger(this.#defaultTimeoutMs) ||
      this.#defaultTimeoutMs < 1
    ) {
      throw new TypeError(
        "Parser queue, memory, and timeout limits are invalid",
      );
    }
    while (this.#workers.length < this.#minWorkers) {
      if (!this.#spawnWorker()) break;
    }
  }

  get parserSlots(): number {
    return Math.min(
      this.#maxWorkers,
      this.#queueLimit,
      Math.floor(this.#maxOutstandingBytes / this.#maxSourceBytes),
    );
  }

  get stats(): ParserPoolStats {
    return {
      active: this.#workers.filter((slot) => slot.jobId !== null).length,
      cache: {
        bytes: this.#cacheBytes,
        entries: this.#parseCache.size,
        evictions: this.#cacheEvictions,
        hits: this.#cacheHits,
        misses: this.#cacheMisses,
      },
      outstandingBytes: this.#outstandingBytes,
      queued: this.#pending.length,
      state: this.#state,
      workers: this.#workers.length,
    };
  }

  parse(
    request: ParseSourceRequest,
    options: ParserJobOptions = {},
  ): Promise<SyntaxFacts> {
    if (this.#state !== "open") {
      return Promise.reject(
        parserError("closed", "Parser worker pool is closed", false),
      );
    }
    if (options.signal?.aborted) {
      return Promise.reject(
        parserError("aborted", "Parser request was aborted", true),
      );
    }
    if (
      request.maxNodes !== undefined &&
      (!Number.isFinite(request.maxNodes) ||
        !Number.isInteger(request.maxNodes) ||
        request.maxNodes < 1)
    ) {
      return Promise.reject(
        parserError(
          "invalid-request",
          "Parser maxNodes must be a finite positive integer",
          false,
        ),
      );
    }
    const bytes = Buffer.byteLength(request.source);
    if (bytes > this.#maxSourceBytes) {
      return Promise.reject(
        parserError(
          "source-too-large",
          "Parser source exceeds the configured byte limit",
          false,
        ),
      );
    }
    if (
      this.#jobs.size >= this.#queueLimit ||
      this.#outstandingBytes + bytes > this.#maxOutstandingBytes
    ) {
      return Promise.reject(
        parserError("queue-full", "Parser worker queue is full", true),
      );
    }
    const timeoutMs = options.timeoutMs ?? this.#defaultTimeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
      return Promise.reject(
        parserError(
          "timeout",
          "Parser timeout must be a positive integer",
          false,
        ),
      );
    }

    const checkoutRoot =
      this.#usesDefaultTransport && isNativePackLanguage(request.languageId)
        ? (this.#nativePackContext?.checkoutRoot ??
          currentWorkspace()?.checkoutRoot)
        : undefined;
    const cacheKey = checkoutRoot ? undefined : this.#cacheKey(request);
    if (cacheKey) {
      const hit = this.#lookupCache(cacheKey);
      if (hit) return Promise.resolve(hit);
    }

    return new Promise<SyntaxFacts>((resolve, reject) => {
      const id = this.#nextJobId;
      this.#nextJobId += 1;
      const job: QueuedJob = {
        bytes,
        cacheKey,
        id,
        reject,
        request,
        resolve,
        timer: setTimeout(() => {
          this.#cancel(
            id,
            parserError("timeout", "Parser request timed out", true),
          );
        }, timeoutMs),
        ...(options.signal ? { signal: options.signal } : {}),
      };
      if (options.signal) {
        job.abortHandler = () => {
          this.#cancel(
            id,
            parserError("aborted", "Parser request was aborted", true),
          );
        };
        options.signal.addEventListener("abort", job.abortHandler, {
          once: true,
        });
      }
      this.#jobs.set(id, job);
      this.#pending.push(job);
      this.#outstandingBytes += bytes;
      if (checkoutRoot) {
        void this.#selectPacks(job, checkoutRoot);
      } else {
        this.#dispatch();
      }
    });
  }

  async #selectPacks(job: QueuedJob, checkoutRoot: string): Promise<void> {
    try {
      const config = this.#nativePackContext?.config ?? (await currentConfig());
      if (!this.#jobs.has(job.id)) return;
      job.packs = await nativeGrammarSet(
        [job.request.languageId],
        config,
        checkoutRoot,
        {
          signal: job.signal,
        },
      );
      if (!this.#jobs.has(job.id)) return;
      job.cacheKey = this.#cacheKey(job.request, job.packs?.identity);
      const hit = this.#lookupCache(job.cacheKey);
      if (hit) {
        this.#pending.splice(this.#pending.indexOf(job), 1);
        this.#forget(job);
        job.resolve(hit);
        this.#afterSettlement();
      } else {
        this.#dispatch();
      }
    } catch (error) {
      this.#cancel(
        job.id,
        parserError(
          "worker-error",
          error instanceof Error ? error.message : String(error),
          false,
        ),
      );
    }
  }

  async close(options: { drain?: boolean } = {}): Promise<void> {
    if (this.#state === "closed") return await this.#awaitRetirements();
    this.#state = "closing";
    if (!options.drain) {
      for (const id of [...this.#jobs.keys()]) {
        this.#cancel(
          id,
          parserError(
            "closed",
            "Parser worker pool closed before completion",
            true,
          ),
        );
      }
    }
    if (this.#jobs.size > 0) {
      await new Promise<void>((resolve) => this.#drainWaiters.push(resolve));
    }
    this.#terminateAll();
    await this.#awaitRetirements();
  }

  async #awaitRetirements(): Promise<void> {
    if (this.#retirements.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([...this.#retirements]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                parserError(
                  "worker-error",
                  "Parser worker retirement timed out",
                  false,
                ),
              ),
            this.#defaultTimeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  #spawnWorker(packs?: NativeGrammarSet): WorkerSlot | undefined {
    try {
      const worker =
        packs || (this.#usesDefaultTransport && isEmbeddedBunExecutable())
          ? createNativeProcessTransport(new URL(this.#workerUrl), "parser")
          : this.#workerFactory(this.#workerUrl);
      worker.unref?.();
      const slot: WorkerSlot = {
        grammar: packs?.identity,
        jobId: null,
        ready: false,
        worker,
      };
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        this.#handleMessage(slot, event.data);
      };
      worker.onerror = (event: ErrorEvent) => {
        this.#handleWorkerFailure(
          slot,
          event.message || "Parser worker failed",
        );
      };
      this.#workers.push(slot);
      worker.postMessage({
        manifest: this.#dynamicGrammarManifest,
        ...(packs ? { packs } : {}),
        type: "initialize",
      });
      return slot;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (packs) this.#failGrammarJobs(packs.identity, message);
      else this.#failAll(message);
      return undefined;
    }
  }

  #failGrammarJobs(grammar: string, message: string): void {
    for (const job of this.#pending.filter(
      (job) => job.packs?.identity === grammar,
    )) {
      this.#pending.splice(this.#pending.indexOf(job), 1);
      this.#forget(job);
      job.reject(parserError("worker-error", message, false));
    }
    this.#afterSettlement();
  }

  #failAll(message: string): void {
    for (const job of [...this.#jobs.values()]) {
      this.#forget(job);
      job.reject(parserError("worker-error", message, false));
    }
    this.#pending.length = 0;
    this.#terminateAll();
  }

  #dispatch(): void {
    if (this.#state === "closed") return;
    while (true) {
      const job = this.#pending[0];
      if (!job?.cacheKey) return;
      const grammar = job.packs?.identity;
      const slot = this.#workers.find(
        (worker) =>
          worker.grammar === grammar && worker.ready && worker.jobId === null,
      );
      if (!slot) {
        const initializing = this.#workers.some(
          (worker) => worker.grammar === grammar && !worker.ready,
        );
        if (!initializing) {
          if (
            this.#workers.length + this.#retirements.size <
            this.#maxWorkers
          ) {
            this.#spawnWorker(job.packs);
          } else {
            const incompatible = this.#workers.find(
              (worker) =>
                worker.grammar !== grammar &&
                worker.ready &&
                worker.jobId === null,
            );
            if (incompatible) this.#removeWorker(incompatible);
          }
        }
        return;
      }
      this.#pending.shift();
      slot.jobId = job.id;
      try {
        slot.worker.postMessage({
          id: job.id,
          request: {
            ...job.request,
            maxNodes: Math.min(
              job.request.maxNodes ?? this.#maxNodesPerJob,
              this.#maxNodesPerJob,
            ),
          },
          type: "parse",
        });
      } catch (error) {
        this.#handleWorkerFailure(
          slot,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  #handleMessage(slot: WorkerSlot, response: WorkerResponse): void {
    if (!this.#workers.includes(slot)) return;
    if (response.type === "ready") {
      if (!response.ok) {
        this.#handleWorkerFailure(
          slot,
          response.error?.message ?? "Parser worker initialization failed",
        );
        return;
      }
      slot.ready = true;
      this.#dispatch();
      return;
    }
    if (slot.jobId !== response.id) return;
    const job = this.#jobs.get(response.id);
    slot.jobId = null;
    if (!job) {
      this.#dispatch();
      return;
    }
    this.#forget(job);
    if (response.ok && response.facts) {
      job.resolve(this.#cacheResult(job.cacheKey!, response.facts));
    } else {
      job.reject(
        new ParserError(
          response.error ?? {
            code: "worker-error",
            message: "Parser worker returned an invalid response",
            retryable: false,
          },
        ),
      );
    }
    this.#afterSettlement();
  }

  #handleWorkerFailure(slot: WorkerSlot, message: string): void {
    if (!this.#workers.includes(slot)) return;
    const jobId = slot.jobId;
    const failedDuringInitialization = !slot.ready;
    this.#removeWorker(slot);
    if (failedDuringInitialization) {
      if (slot.grammar) this.#failGrammarJobs(slot.grammar, message);
      else this.#failAll(message);
      return;
    }
    if (jobId !== null) {
      const job = this.#jobs.get(jobId);
      if (job) {
        this.#forget(job);
        job.reject(parserError("worker-error", message, true));
      }
    }
    this.#afterSettlement();
  }

  #cancel(id: number, error: ParserError): void {
    const job = this.#jobs.get(id);
    if (!job) return;
    const pendingIndex = this.#pending.findIndex(
      (candidate) => candidate.id === id,
    );
    if (pendingIndex >= 0) this.#pending.splice(pendingIndex, 1);
    const slot = this.#workers.find((candidate) => candidate.jobId === id);
    if (slot) this.#removeWorker(slot);
    this.#forget(job);
    job.reject(error);
    this.#afterSettlement();
  }

  #forget(job: QueuedJob): void {
    clearTimeout(job.timer);
    if (job.signal && job.abortHandler) {
      job.signal.removeEventListener("abort", job.abortHandler);
    }
    this.#jobs.delete(job.id);
    this.#outstandingBytes -= job.bytes;
  }

  #removeWorker(slot: WorkerSlot): void {
    const index = this.#workers.indexOf(slot);
    if (index < 0) return;
    this.#workers.splice(index, 1);
    const retirement = Promise.resolve()
      .then(() => slot.worker.terminate())
      .then(() => {
        this.#retirements.delete(retirement);
        this.#afterSettlement();
      });
    this.#retirements.add(retirement);
    void retirement.catch(() => {});
  }

  #afterSettlement(): void {
    if (
      this.#state !== "closed" &&
      (this.#pending.length > 0 ||
        (this.#state === "open" && this.#workers.length < this.#minWorkers))
    ) {
      while (
        this.#pending.length === 0 &&
        this.#workers.length + this.#retirements.size < this.#minWorkers &&
        this.#workers.length + this.#retirements.size < this.#maxWorkers
      ) {
        if (!this.#spawnWorker()) return;
      }
      this.#dispatch();
    }
    if (this.#jobs.size === 0 && this.#state === "closing") {
      for (const resolve of this.#drainWaiters.splice(0)) resolve();
    }
  }

  #lookupCache(key: string): SyntaxFacts | undefined {
    const cached = this.#parseCache.get(key);
    if (cached) {
      this.#parseCache.delete(key);
      this.#parseCache.set(key, cached);
      this.#cacheHits += 1;
      return structuredClone(cached.facts);
    }
    this.#cacheMisses += 1;
  }

  #cacheKey(request: ParseSourceRequest, nativeGrammar?: string): string {
    return sha256(
      JSON.stringify({
        extractorVersion: request.extractorVersion ?? null,
        grammarManifestFingerprint:
          this.#dynamicGrammarManifest?.fingerprint ?? "native",
        grammarVersion: request.grammarVersion ?? null,
        languageId: request.languageId,
        nativeGrammar,
        maxNodes: Math.min(
          request.maxNodes ?? this.#maxNodesPerJob,
          this.#maxNodesPerJob,
        ),
        sourceDigest: sha256(request.source),
      }),
    );
  }

  #cacheResult(key: string, facts: SyntaxFacts): SyntaxFacts {
    if (this.#maxParseCacheEntries === 0 || this.#maxParseCacheBytes === 0)
      return facts;
    const bytes = Buffer.byteLength(JSON.stringify(facts));
    if (bytes > this.#maxParseCacheBytes) return facts;
    const existing = this.#parseCache.get(key);
    if (existing) {
      this.#cacheBytes -= existing.bytes;
      this.#parseCache.delete(key);
    }
    this.#parseCache.set(key, { bytes, facts });
    this.#cacheBytes += bytes;
    while (
      this.#parseCache.size > this.#maxParseCacheEntries ||
      this.#cacheBytes > this.#maxParseCacheBytes
    ) {
      const oldestKey = this.#parseCache.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.#parseCache.get(oldestKey);
      this.#parseCache.delete(oldestKey);
      this.#cacheBytes -= evicted?.bytes ?? 0;
      this.#cacheEvictions += 1;
    }
    // The worker transferred ownership. Copy only for the mutable caller.
    return structuredClone(facts);
  }

  #clearCache(): void {
    this.#parseCache.clear();
    this.#cacheBytes = 0;
  }

  #terminateAll(): void {
    this.#state = "closed";
    for (const slot of [...this.#workers]) this.#removeWorker(slot);
    this.#clearCache();
    for (const resolve of this.#drainWaiters.splice(0)) resolve();
  }
}
