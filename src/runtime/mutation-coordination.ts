import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statfsSync,
  type BigIntStats,
} from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { linuxDirectoryHasNoDefaultAcl } from "./linux-file-access.ts";
import { localCoordinationRoot } from "./local-coordination-root.ts";
import {
  macPathHasNoAcl,
  macVolumeEnforcesOwnership,
} from "./mac-file-access.ts";
import { systemAccount } from "./private-lock-directory.ts";
import { assertTransactionLockBudget } from "./transaction-lock.ts";

interface CoordinationOptions {
  deadline?: Date | number;
  pollMs?: number;
  signal?: AbortSignal;
  tryOnly?: boolean;
}

export interface MutationCoordinationLease {
  token: string;
  fence(): Promise<void>;
  release(): Promise<void>;
}

interface Owner {
  pid: number;
  token: string;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function isBusy(error: unknown): boolean {
  return /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/u.test(
    String((error as { code?: unknown })?.code ?? ""),
  );
}

// Network and unknown filesystems must use the shared on-volume guard. The
// temporary coordinator cannot arbitrate concurrent access from two machines.
const localFilesystems = new Set([
  0xef53, // ext
  0x58465342, // XFS
  0x9123683e, // Btrfs
  0x01021994, // tmpfs
]);

/** Choose the account-private coordinator only for a locally owned scope. */
export function canUseTemporaryMutationCoordination(
  canonical: string,
): boolean {
  if (process.platform !== "darwin" && process.platform !== "linux")
    return false;
  const uid = process.geteuid!();
  let candidate = canonical;
  let nearest: string | undefined;
  let childOwned = false;
  while (true) {
    const parent = path.dirname(candidate);
    let info;
    try {
      info = lstatSync(candidate);
    } catch (error) {
      if (!isMissing(error)) throw error;
      if (parent === candidate) return false;
      candidate = parent;
      continue;
    }
    if (!nearest) {
      if (info.uid !== uid) return false;
      nearest = candidate;
    }
    if (info.isSymbolicLink() || (info.uid !== uid && info.uid !== 0))
      return false;
    const stickyParent =
      info.isDirectory() && childOwned && (info.mode & 0o1000) !== 0;
    if ((info.mode & 0o022) !== 0 && !stickyParent) return false;
    if (process.platform === "darwin" && !macPathHasNoAcl(candidate))
      return false;
    if (parent === candidate) break;
    childOwned = info.uid === uid;
    candidate = parent;
  }
  const type = statfsSync(nearest).type;
  return process.platform === "darwin"
    ? type === 26 && macVolumeEnforcesOwnership(nearest)
    : localFilesystems.has(type >>> 0);
}

/** Confirm new files and missing parents cannot inherit shared write access. */
export function canCreatePrivateMutationPath(canonical: string): boolean {
  if ((process.umask() & 0o022) !== 0o022) return false;
  // The Darwin scope check rejects ACLs on existing ancestors.
  if (process.platform !== "linux") return true;
  let directory = path.dirname(canonical);
  while (true) {
    try {
      return (
        lstatSync(directory).isDirectory() &&
        linuxDirectoryHasNoDefaultAcl(directory)
      );
    } catch (error) {
      if (!isMissing(error)) throw error;
      const parent = path.dirname(directory);
      if (parent === directory) return false;
      directory = parent;
    }
  }
}

export function requiresSharedMutationRemoval(canonical: string): boolean {
  // An owned file may qualify in a sticky directory that cannot stay private
  // once its child name is removed.
  return !canUseTemporaryMutationCoordination(path.dirname(canonical));
}

function coordinationError(code: string, message: string, retryable = false) {
  return Object.assign(new Error(message), { code, retryable });
}

function unsafe(
  message = "Temporary mutation coordination storage is not private",
): Error {
  return coordinationError("lock_database_unsafe", message);
}

async function privateTempDirectory(root: string): Promise<string> {
  const account = await systemAccount();
  const temp = realpathSync.native(root);
  const metadata = lstatSync(temp);
  if (
    !metadata.isDirectory() ||
    (metadata.uid !== 0 && metadata.uid !== account.uid) ||
    ((metadata.mode & 0o022) !== 0 && (metadata.mode & 0o1000) === 0) ||
    (process.platform === "darwin" &&
      (!macPathHasNoAcl(temp) || !macVolumeEnforcesOwnership(temp)))
  )
    throw unsafe();
  const directory = path.join(temp, `ast-mcp-coordination-${account.uid}`);
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const privateMetadata = lstatSync(directory);
  if (
    !privateMetadata.isDirectory() ||
    privateMetadata.uid !== account.uid ||
    (privateMetadata.mode & 0o777) !== 0o700 ||
    (process.platform === "darwin" && !macPathHasNoAcl(directory))
  )
    throw unsafe();
  return directory;
}

function validateFile(
  filePath: string,
  optional = false,
): BigIntStats | undefined {
  try {
    const metadata = lstatSync(filePath, { bigint: true });
    if (metadata.nlink > 1n)
      throw unsafe(
        `Mutation coordination file has extra hard links: ${filePath}`,
      );
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1n ||
      metadata.uid !== BigInt(process.geteuid!()) ||
      (metadata.mode & 0o777n) !== 0o600n ||
      (process.platform === "darwin" && !macPathHasNoAcl(filePath))
    )
      throw unsafe();
    return metadata;
  } catch (error) {
    if (optional && isMissing(error)) return;
    throw error;
  }
}

function processExited(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1)
    throw coordinationError(
      "lock_record_invalid",
      "Invalid writer process identity",
    );
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Treat a live, reused, or inaccessible PID as owned, never as abandoned.
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

class CoordinationStore {
  readonly #db: Database;
  readonly #identity: BigIntStats;
  readonly #directoryIdentity: BigIntStats;
  readonly #first;
  readonly #enqueue;
  readonly #dequeue;
  readonly #enter;
  readonly #owner;
  readonly #remove;
  readonly #claim;

  constructor(
    readonly filePath: string,
    original?: CoordinationStore,
  ) {
    this.#directoryIdentity = lstatSync(path.dirname(filePath), {
      bigint: true,
    });
    this.#identity = validateFile(filePath)!;
    if (original && !this.matches(original))
      throw unsafe("Mutation coordination database or directory was replaced");
    validateFile(filePath + "-wal", true);
    validateFile(filePath + "-shm", true);
    this.#db = new Database(filePath, { create: false, strict: true });
    try {
      this.#db.exec("PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 0");
      const mode = this.#db
        .query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL")
        .get();
      if (mode?.journal_mode !== "wal")
        throw coordinationError(
          "lock_database_unavailable",
          "Cannot enable mutation WAL",
        );
      this.#db.exec("PRAGMA synchronous = NORMAL");
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS mutation_owners_v1 (
          resource TEXT PRIMARY KEY NOT NULL,
          pid INTEGER NOT NULL,
          token TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS mutation_waiters_v1 (
          sequence INTEGER PRIMARY KEY,
          resource TEXT NOT NULL,
          pid INTEGER NOT NULL,
          token TEXT UNIQUE NOT NULL,
          deadline INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS mutation_waiters_resource_v1
          ON mutation_waiters_v1 (resource, sequence);
      `);
      this.#owner = this.#db.query<Owner, [string]>(
        "SELECT pid, token FROM mutation_owners_v1 WHERE resource = ?",
      );
      this.#remove = this.#db.query<never, [string, string]>(
        "DELETE FROM mutation_owners_v1 WHERE resource = ? AND token = ?",
      );
      const insert = this.#db.query<never, [string, number, string]>(
        "INSERT INTO mutation_owners_v1(resource, pid, token) VALUES (?, ?, ?)",
      );
      this.#first = this.#db.query<Owner & { deadline: number }, [string]>(
        "SELECT pid, token, deadline FROM mutation_waiters_v1 WHERE resource = ? ORDER BY sequence LIMIT 1",
      );
      const count = this.#db.query<{ count: number }, [string]>(
        "SELECT COUNT(*) AS count FROM mutation_waiters_v1 WHERE resource = ?",
      );
      const admitted = this.#db.query<{ token: string }, [string]>(
        "SELECT token FROM mutation_waiters_v1 WHERE token = ?",
      );
      const enqueue = this.#db.query<never, [string, number, string, number]>(
        "INSERT OR IGNORE INTO mutation_waiters_v1 (resource, pid, token, deadline) VALUES (?, ?, ?, ?)",
      );
      this.#dequeue = this.#db.query<never, [string]>(
        "DELETE FROM mutation_waiters_v1 WHERE token = ?",
      );
      const clearExpired = this.#db.query<never, [string, number]>(
        "DELETE FROM mutation_waiters_v1 WHERE resource = ? AND deadline <= ?",
      );
      const waiters = this.#db.query<Owner, [string]>(
        "SELECT pid, token FROM mutation_waiters_v1 WHERE resource = ?",
      );
      this.#enqueue = this.#db.transaction(
        (resource: string, token: string, deadline: number) => {
          clearExpired.run(resource, Date.now());
          if (admitted.get(token)) return;
          if (count.get(resource)!.count >= 256) {
            for (const waiter of waiters.all(resource)) {
              if (processExited(waiter.pid)) this.#dequeue.run(waiter.token);
            }
            if (count.get(resource)!.count >= 256) throw queueFull();
          }
          enqueue.run(resource, process.pid, token, deadline);
        },
      );
      const claim = (resource: string, token: string, queued: boolean) => {
        clearExpired.run(resource, Date.now());
        if (this.#owner.get(resource)?.token === token) {
          this.#dequeue.run(token);
          return true;
        }
        let first = this.#first.get(resource);
        while (first && processExited(first.pid)) {
          this.#dequeue.run(first.token);
          first = this.#first.get(resource);
        }
        if (
          queued
            ? first?.token !== token
            : first !== null && first.token !== token
        )
          return false;
        const owner = this.#owner.get(resource);
        if (owner) {
          if (!processExited(owner.pid)) return false;
          this.#remove.run(resource, owner.token);
        }
        insert.run(resource, process.pid, token);
        if (queued || first?.token === token) this.#dequeue.run(token);
        return true;
      };
      this.#claim = this.#db.transaction(claim);
      this.#enter = this.#db.transaction(
        (resource: string, token: string, deadline: number) => {
          if (claim(resource, token, false)) return true;
          this.#enqueue(resource, token, deadline);
          return false;
        },
      );
      this.verify();
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  matches(other: CoordinationStore): boolean {
    return (
      this.#identity.dev === other.#identity.dev &&
      this.#identity.ino === other.#identity.ino &&
      this.#directoryIdentity.dev === other.#directoryIdentity.dev &&
      this.#directoryIdentity.ino === other.#directoryIdentity.ino
    );
  }

  verify(): void {
    const directory = path.dirname(this.filePath);
    const dir = lstatSync(directory, { bigint: true });
    if (
      !dir.isDirectory() ||
      dir.dev !== this.#directoryIdentity.dev ||
      dir.ino !== this.#directoryIdentity.ino ||
      dir.uid !== BigInt(process.geteuid!()) ||
      (dir.mode & 0o777n) !== 0o700n ||
      (process.platform === "darwin" && !macPathHasNoAcl(directory))
    )
      throw unsafe("Mutation coordination directory changed or is not private");
    validateFile(this.filePath + "-wal", true);
    validateFile(this.filePath + "-shm", true);
    const current = validateFile(this.filePath);
    if (
      current?.dev !== this.#identity.dev ||
      current.ino !== this.#identity.ino
    )
      throw unsafe("Mutation coordination database was replaced");
  }

  enter(
    resource: string,
    token: string,
    deadline: number,
    tryOnly: boolean,
  ): boolean {
    this.verify();
    if (tryOnly) return this.#claim.immediate(resource, token, false);
    return this.#enter.immediate(resource, token, deadline);
  }

  queuedClaim(resource: string, token: string): boolean {
    this.verify();
    // A read avoids grabbing the database writer lock for live owners.
    const current = this.#owner.get(resource);
    if (current && current.token !== token && !processExited(current.pid))
      return false;
    const first = this.#first.get(resource);
    if (
      first &&
      first.token !== token &&
      first.deadline > Date.now() &&
      !processExited(first.pid)
    )
      return false;
    return this.#claim.immediate(resource, token, true);
  }

  close(): void {
    this.#db.close();
  }

  fence(resource: string, token: string): void {
    this.verify();
    if (this.#owner.get(resource)?.token !== token)
      throw coordinationError("lock_fenced", "Mutation ownership was lost");
  }

  cancel(token: string): void {
    this.verify();
    this.#dequeue.run(token);
  }

  release(resource: string, token: string): void {
    this.verify();
    this.#remove.run(resource, token);
  }
}

function queueFull(): Error {
  return coordinationError(
    "lock_queue_full",
    "Mutation coordination queue is full",
    true,
  );
}

async function releaseAndRetry(
  operation: () => void | Promise<void>,
): Promise<void> {
  const releaseDeadline = Date.now() + 5_000;
  while (true) {
    try {
      await operation();
      return;
    } catch (error) {
      if (!isBusy(error) || Date.now() >= releaseDeadline) throw error;
      await delay(5);
    }
  }
}

export function createTemporaryMutationCoordinator(
  root: string | (() => Promise<string>),
) {
  const pending = new Map<string, number>();
  let coordinator: Promise<CoordinationStore> | undefined;
  let current: CoordinationStore | undefined;
  let original: CoordinationStore | undefined;
  let filePath: string | undefined;

  function storageFailure(error: unknown): boolean {
    const code = String((error as { code?: unknown })?.code ?? "");
    return (
      (/^SQLITE_/u.test(code) && !isBusy(error)) ||
      /^lock_database_/u.test(code) ||
      ["ENOENT", "EACCES", "EPERM", "EIO"].includes(code)
    );
  }

  function unavailable(error: unknown): Error {
    const code = String((error as { code?: unknown })?.code ?? "unknown");
    const reason = error instanceof Error ? error.message : String(error);
    return Object.assign(
      new Error(
        `Mutation coordination store unavailable at ${filePath ?? "the private runtime directory"} (${code}: ${reason}). Restore its original private files and remove extra hard links, then retry; restart all AST-MCP writers if recovery fails.`,
        { cause: error },
      ),
      {
        code: "coordination_store_unavailable",
        retryable: false,
        details: { path: filePath ?? null, cause: code, reason },
      },
    );
  }

  function retire(store: CoordinationStore | undefined) {
    if (!store || current !== store) return;
    current = undefined;
    coordinator = undefined;
    try {
      store.close();
    } catch {
      /* A broken SQLite connection may already be closed. */
    }
  }

  async function useStore<T>(
    operation: (store: CoordinationStore) => T,
    deadline: number,
    signal?: AbortSignal,
    recovery = { remaining: 1 },
  ): Promise<T> {
    for (;;) {
      assertTransactionLockBudget(deadline, signal);
      let store: CoordinationStore | undefined;
      try {
        store = await getCoordinator();
        assertTransactionLockBudget(deadline, signal);
        // Another request may have retired a shared connection before this continuation.
        if (store !== current) store = await getCoordinator();
        assertTransactionLockBudget(deadline, signal);
        return operation(store);
      } catch (error) {
        if (!storageFailure(error)) throw error;
        retire(store);
        if (recovery.remaining-- === 0) throw unavailable(error);
      }
    }
  }

  function getCoordinator(): Promise<CoordinationStore> {
    coordinator ??= Promise.resolve(typeof root === "string" ? root : root())
      .then((directory) => {
        original?.verify();
        return privateTempDirectory(directory);
      })
      .then((directory) => {
        filePath = path.join(directory, "mutation-leases-v1.sqlite");
        if (!original) {
          try {
            closeSync(
              openSync(
                filePath,
                constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
                0o600,
              ),
            );
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
        }
        const opened = new CoordinationStore(filePath, original);
        original ??= opened;
        current = opened;
        return opened;
      })
      .catch((error) => {
        coordinator = undefined;
        throw error;
      });
    return coordinator;
  }

  async function acquire(
    resource: string,
    options: CoordinationOptions = {},
  ): Promise<MutationCoordinationLease> {
    const deadline =
      options.deadline instanceof Date
        ? options.deadline.getTime()
        : (options.deadline ?? Date.now() + 10_000);
    const token = randomUUID();
    const pause = () =>
      delay(
        Math.max(1, Math.min(options.pollMs ?? 10, deadline - Date.now())),
        undefined,
        { signal: options.signal },
      ).catch(() => assertTransactionLockBudget(deadline, options.signal));
    const waiters = pending.get(resource) ?? 0;
    if (waiters >= 256) throw queueFull();
    pending.set(resource, waiters + 1);
    let queued = false;
    const recovery = { remaining: 1 };
    try {
      while (true) {
        assertTransactionLockBudget(deadline, options.signal);
        try {
          const claimed = await useStore(
            (active) => {
              if (queued) return active.queuedClaim(resource, token);
              const entered = active.enter(
                resource,
                token,
                deadline,
                !!options.tryOnly,
              );
              queued = !entered && !options.tryOnly;
              return entered;
            },
            deadline,
            options.signal,
            recovery,
          );
          if (claimed) break;
        } catch (error) {
          if (!isBusy(error)) throw error;
        }
        if (options.tryOnly)
          throw coordinationError(
            "lock_busy",
            "Mutation ownership is already held",
            true,
          );
        await pause();
      }
    } catch (error) {
      if (queued)
        await releaseAndRetry(() =>
          useStore((active) => active.cancel(token), Date.now() + 5_000),
        ).catch(() => {
          process.stderr.write("ast-mcp: mutation queue cleanup failed\n");
        });
      throw error;
    } finally {
      const remaining = (pending.get(resource) ?? 1) - 1;
      if (remaining) pending.set(resource, remaining);
      else pending.delete(resource);
    }
    return {
      token,
      async fence() {
        await useStore(
          (active) => active.fence(resource, token),
          Date.now() + 5_000,
        );
      },
      release: () =>
        releaseAndRetry(() =>
          useStore(
            (active) => active.release(resource, token),
            Date.now() + 5_000,
          ),
        ),
    };
  }

  return {
    acquire,
    /** Close an idle coordinator after its callers release all leases. */
    async close() {
      (await coordinator)?.close();
      coordinator = undefined;
      current = undefined;
    },
  };
}

export const { acquire: acquireMutationCoordination } =
  createTemporaryMutationCoordinator(localCoordinationRoot);
