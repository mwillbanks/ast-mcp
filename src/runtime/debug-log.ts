import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import {
  type FileHandle,
  rename,
  lstat,
  mkdir,
  open,
  opendir,
  realpath,
  unlink,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { debugDirectory, type DebugLocation } from "./debug-path";
import { failureChain, telemetryFailure } from "./failure-origin";
import type { Sample } from "./pressure";

const MIB = 1024 * 1024;
const WEEK = 7 * 24 * 60 * 60 * 1000;
const SEGMENT =
  /^ast-mcp-([1-9]\d{0,9})-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}(\.active)?\.ndjson$/u;
// Accept only path-like components, not URLs, header syntax or opaque credentials.
const credential =
  /(?:secret|authorization|bearer|cookie|password|token|receipt|(?:^|[^a-z])(?:ph[cx]_|sk[-_]|gh[pousr]_|xox[a-z]-|AKIA|ASIA)|[\w-]+\.[\w-]+\.[\w-]{8,}|[a-z0-9]{40})/iu;
export function localPath(value: unknown) {
  if (typeof value !== "string" || !value.length || value.length > 4096) return;
  const body = value.replace(/^[A-Za-z]:[\\/]/u, "");
  if (!/^[\p{L}\p{N}_. +()[\]$\\/-]+$/u.test(body) || credential.test(body))
    return;
  return value;
}
function locations(value: unknown) {
  if (typeof value !== "string") return;
  const lines: string[] = [];
  for (const line of value.slice(0, 16384).split("\n").slice(1, 32)) {
    const match =
      /^\s*at (?:async )?(?:([\w.$<>]+) \()?((?:[A-Za-z]:)?[\\/][^()\r\n]+\.[cm]?[jt]sx?:\d+:\d+)\)?$/u.exec(
        line,
      );
    if (
      match &&
      localPath(match[2]?.replace(/:\d+:\d+$/u, "")) &&
      !credential.test(match[1] ?? "")
    )
      lines.push([match[1], match[2]].filter(Boolean).join(" "));
  }
  return lines.join("\n") || undefined;
}
function errorFields({
  value,
  origin,
}: ReturnType<typeof failureChain>[number]) {
  const { path: filename, errno, syscall, stack, code } = value;
  const details =
    value.details && typeof value.details === "object"
      ? (value.details as Record<string, unknown>)
      : {};
  const count = (n: unknown) =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  return {
    site: origin?.site,
    reason: origin?.reason,
    code:
      typeof code === "string" && Object.hasOwn(os.constants.errno, code)
        ? code
        : telemetryFailure(value).code,
    expected: count(details.expected),
    matches: count(details.matches),
    item: count(details.operation),
    limit: count(details.limit),
    path: localPath(filename),
    errno: typeof errno === "number" ? errno : undefined,
    syscall:
      typeof syscall === "string" &&
      /^(?:open|lstat|stat|realpath|read|write|unlink|link|rename|mkdir|rmdir|readdir|access|copyfile|chmod|chown|fsync|close)$/u.test(
        syscall,
      )
        ? syscall
        : undefined,
    stack: locations(stack),
  };
}
type ErrorFields = ReturnType<typeof errorFields>;
export function localFailure(
  error: unknown,
): Partial<ErrorFields> & { causes?: ErrorFields[] } {
  try {
    const [first, ...causes] = failureChain(error).map(errorFields);
    return { ...first, causes: causes.length ? causes : undefined };
  } catch {
    return { code: "unexpected_error" };
  }
}

export type LocalRecord = {
  event:
    | "startup"
    | "shutdown"
    | "operation_start"
    | "operation_end"
    | "policy"
    | "phase"
    | "item"
    | "failure"
    | "worker"
    | "delivery"
    | "stall"
    | "disconnect"
    | "child_stop"
    | "child_exit"
    | "loss";
  session?: string;
  operation?: string;
  parent?: string;
  tool?: string;
  workspace?: string;
  path?: string;
  index?: number;
  strategy?: string;
  range?: number[];
  bytes?: number;
  worker?: string;
  queued?: number;
  phase?: string;
  outcome?: string;
  transport?: string;
  enabled?: boolean;
  globalEnabled?: boolean;
  status?: number;
  childPid?: number;
  heartbeat?: number;
  rss?: number;
  peakRss?: number;
  progress?: Sample;
  duration?: number;
} & Partial<ReturnType<typeof localFailure>>;
export interface DebugLog {
  readonly enabled: boolean;
  readonly dropped: number;
  write(record: LocalRecord): void;
  close(): Promise<void>;
}
export interface DebugLogOptions extends DebugLocation {
  enabled: boolean;
  pendingBytes?: number;
  segmentBytes?: number;
  retainedBytes?: number;
  write?(file: FileHandle, chunk: Buffer): Promise<number>;
  retire?: typeof rename;
}
const disabled: DebugLog = {
  enabled: false,
  dropped: 0,
  write() {},
  async close() {},
};

type Scope = {
  log: DebugLog;
  session: string;
  operation: string;
  tool: string;
  parent?: string;
};
const context = new AsyncLocalStorage<Scope>();
export function debugContext<T>(
  log: DebugLog | undefined,
  session: string,
  tool: string,
  run: () => T,
) {
  if (!log?.enabled) return run();
  return context.run(
    {
      log,
      session,
      tool,
      operation: crypto.randomUUID(),
      parent: context.getStore()?.operation,
    },
    run,
  );
}
export function localReporter() {
  const scope = context.getStore();
  if (!scope) return;
  const { log, ...fields } = scope;
  return (record: LocalRecord) => log.write({ ...fields, ...record });
}

// Create the Windows directory with an explicit inheritable current-user ACL.
// Never repair a preexisting directory or grant access through a reparse point.
async function windowsDirectory(directory: string) {
  const script = `
 $ErrorActionPreference='Stop'
 $p=$env:AST_LOG_DIRECTORY
 $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
 $acl=New-Object Security.AccessControl.DirectorySecurity
 $acl.SetAccessRuleProtection($true,$false)
 $acl.SetOwner($sid)
 $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
 [IO.Directory]::CreateDirectory($p,$acl) | Out-Null
 $info=[IO.DirectoryInfo]::new($p)
 if($info.Attributes -band [IO.FileAttributes]::ReparsePoint){exit 1}
 $actual=$info.GetAccessControl()
 if(!$actual.AreAccessRulesProtected -or $actual.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid){exit 1}
 $rules=$actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
 if($rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or $rules[0].InheritanceFlags -ne 'ContainerInherit,ObjectInherit' -or $rules[0].AccessControlType -ne 'Allow'){exit 1}`;
  const root = process.env.SystemRoot;
  if (!root || !path.isAbsolute(root)) throw new Error("Windows root missing");
  const child = Bun.spawn(
    [
      path.join(root, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ],
    {
      env: { ...process.env, AST_LOG_DIRECTORY: directory },
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
      timeout: 3000,
      killSignal: "SIGKILL",
    },
  );
  if ((await child.exited) !== 0) throw new Error("Private ACL unavailable");
}
async function prepare(directory: string) {
  // Check every existing component before creation. System-owned sticky
  // temporary ancestors are permitted; never follow user-controlled links.
  const chain: string[] = [];
  for (
    let item = directory;
    path.dirname(item) !== item;
    item = path.dirname(item)
  )
    chain.unshift(item);
  for (const item of chain) {
    let stat = await lstat(item).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return undefined;
    });
    if (stat?.isDirectory()) {
      // Do not put operator evidence into a repository via XDG_STATE_HOME.
      const git = await lstat(path.join(item, ".git")).catch(
        (e: NodeJS.ErrnoException) => {
          if (e.code !== "ENOENT") throw e;
          return undefined;
        },
      );
      if (git) throw new Error("Repository state root");
    }
    if (!stat) {
      if (process.platform === "win32" && item === directory)
        await windowsDirectory(directory);
      else
        await mkdir(item, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== "EEXIST") throw e;
        });
      stat = await lstat(item);
    } else if (process.platform === "win32" && item === directory)
      await windowsDirectory(directory);
    if (
      process.platform === "darwin" &&
      stat.uid === 0 &&
      stat.isSymbolicLink() &&
      (item === "/var" || item === "/tmp")
    )
      continue;
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error("Unsafe state root");
    if (
      process.platform !== "win32" &&
      ((stat.uid !== 0 && stat.uid !== process.geteuid?.()) ||
        (item === directory &&
          (stat.uid !== process.geteuid?.() ||
            (stat.mode & 0o777) !== 0o700)) ||
        ((stat.mode & 0o022) !== 0 && !(stat.mode & 0o1000)))
    )
      throw new Error("Unsafe state permissions");
  }
  return realpath(directory);
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
async function segments(directory: string) {
  const entries = [];
  for await (const entry of await opendir(directory)) {
    const match = SEGMENT.exec(entry.name);
    if (!match || !entry.isFile()) continue;
    if (entries.length >= 1024) throw new Error("Debug inventory full");
    const file = path.join(directory, entry.name);
    const stat = await lstat(file).catch(() => undefined);
    if (
      !stat?.isFile() ||
      stat.nlink !== 1 ||
      (process.platform !== "win32" &&
        (stat.uid !== process.geteuid?.() ||
          ![0o600, 0o400].includes(stat.mode & 0o777)))
    )
      continue;
    entries.push({
      file,
      size: stat.size,
      mtime: stat.mtimeMs,
      active:
        !!match[2] && (stat.mode & 0o200) !== 0 && alive(Number(match[1])),
    });
  }
  return entries;
}
async function prune(directory: string, limit: number) {
  const files = await segments(directory);
  let retained = 0;
  for (const entry of files
    .filter((item) => !item.active)
    .sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file))) {
    if (Date.now() - entry.mtime >= WEEK || retained + entry.size > limit)
      await unlink(entry.file).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
      });
    else retained += entry.size;
  }
  return files.filter((item) => item.active).length;
}
export async function inspectDebugLog(options: DebugLocation = {}) {
  const directory = debugDirectory(options);
  const files: string[] = [];
  let dropped = 0;
  if (directory)
    try {
      const stat = await lstat(directory);
      if (
        stat.isDirectory() &&
        (process.platform === "win32" ||
          (stat.uid === process.geteuid?.() && (stat.mode & 0o777) === 0o700))
      ) {
        for (const item of await segments(directory)) {
          if (!item.active) continue;
          files.push(item.file);
          const file = await open(
            item.file,
            constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
          );
          try {
            const buffer = Buffer.alloc(65536);
            const { bytesRead } = await file.read(
              buffer,
              0,
              buffer.length,
              Math.max(0, item.size - buffer.length),
            );
            const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
            const last = lines.at(-2);
            if (last) {
              const value = JSON.parse(last)?.dropped;
              if (Number.isSafeInteger(value) && value >= 0) dropped += value;
            }
          } finally {
            await file.close();
          }
        }
      }
    } catch {
      /* Missing or incomplete evidence never makes doctor fail. */
    }
  return { enabled: files.length > 0, directory, files, dropped };
}

export async function openDebugLog(
  options: DebugLogOptions,
): Promise<DebugLog> {
  if (!options.enabled) return disabled;
  const target = debugDirectory(options);
  if (!target) return disabled;
  const limit = options.pendingBytes ?? MIB;
  const segmentLimit = options.segmentBytes ?? 10 * MIB;
  const retained = options.retainedBytes ?? 50 * MIB;
  let directory: string;
  let file: FileHandle | undefined;
  let name: string;
  let size = 0;
  async function start() {
    name = path.join(
      directory,
      "ast-mcp-" + process.pid + "-" + crypto.randomUUID() + ".active.ndjson",
    );
    file = await open(name, "wx", 0o600);
    size = 0;
    try {
      if ((await prune(directory, retained)) > 5)
        throw new Error("All log slots occupied");
    } catch (error) {
      await file.close();
      file = undefined;
      await unlink(name);
      throw error;
    }
  }
  async function finish() {
    if (!file) return;
    const segment = file;
    file = undefined;
    try {
      // A single same-directory rename has no two-name crash window.
      const retired = path.join(
        directory,
        "ast-mcp-" + process.pid + "-" + crypto.randomUUID() + ".ndjson",
      );
      await (options.retire ?? rename)(name, retired);
    } catch {
      // No space for a new directory entry. Retire the original inode in place.
      await segment.chmod(0o400);
    } finally {
      await segment.close();
    }
    await prune(directory, retained);
  }
  try {
    directory = await prepare(target);
    await start();
  } catch {
    return disabled;
  }
  let dropped = 0;
  let reported = 0;
  let recovering = false;
  let resumeAt = 0;
  let pending = 0;
  let closing: Promise<void> | undefined;
  let writing: Promise<void> | undefined;
  const queue: Buffer[] = [];
  function encode(record: LocalRecord) {
    return Buffer.from(
      JSON.stringify({
        pid: process.pid,
        time: Date.now(),
        monotonic: performance.now(),
        dropped,
        ...record,
      }) + "\n",
    );
  }
  async function append(buffer: Buffer) {
    if (size + buffer.length > segmentLimit) await finish();
    if (!file) await start();
    while (buffer.length) {
      const written = options.write
        ? await options.write(file!, buffer)
        : (await file!.write(buffer)).bytesWritten;
      if (!written) throw new Error("No log progress");
      size += written;
      buffer = buffer.subarray(written);
    }
  }
  async function drain() {
    try {
      while (queue.length) {
        const buffer = queue[0]!;
        await append(buffer);
        pending -= buffer.length;
        queue.shift();
        if (!queue.length && reported < dropped) {
          const loss = dropped;
          await append(encode({ event: "loss" }));
          reported = loss;
        }
      }
    } catch {
      recovering = true;
      dropped += queue.length;
      pending = 0;
      queue.length = 0;
      await finish().catch(() => {});
      resumeAt = performance.now() + 1000;
      recovering = false;
    } finally {
      writing = undefined;
    }
  }
  const log: DebugLog = {
    enabled: true,
    get dropped() {
      return dropped;
    },
    write(record) {
      if (closing) return;
      if (recovering || performance.now() < resumeAt) {
        dropped++;
        return;
      }
      try {
        const line = encode(record);
        if (pending + line.length > limit || line.length > segmentLimit) {
          dropped++;
          return;
        }
        pending += line.length;
        queue.push(line);
        writing ??= drain();
      } catch {
        dropped++;
      }
    },
    close() {
      closing ??= (async () => {
        await writing;
        try {
          if (!recovering && performance.now() >= resumeAt)
            await append(encode({ event: "shutdown" }));
        } catch {
          dropped++;
        }
        await finish().catch(() => {
          dropped++;
        });
      })();
      return closing;
    },
  };
  log.write({ event: "startup", path: localPath(process.cwd()) });
  return log;
}
