#!/usr/bin/env bun
import { realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  commandForPlatform,
  directoryBinaryCandidates,
  executableNames,
  globalBinDirectories,
  isExecutable,
  npmNativeBinaries,
} from "./binary-resolution";
import { isPackageHookEntry, managedAstMcpHookEntry } from "./managed-hook";
import {
  checkLatestVersion,
  compareVersions,
  isLatestVersionCheck,
  type LatestVersionCheck,
} from "./release";

type Scope = "local" | "global";
type Target = "codex" | "claude" | "copilot";
type Transport = "stdio" | "http";

type CheckOptions = {
  host: string;
  port: number;
  root: string;
  scope: Scope;
  service: boolean;
  target: Target;
  transport: Transport;
  url: string;
};
type MutableCheckOptions = Omit<CheckOptions, "url">;
function applyOption(
  options: MutableCheckOptions,
  args: string[],
  index: number,
) {
  const option = args[index];
  const value = args[index + 1];
  switch (option) {
    case "--scope":
      options.scope = value as Scope;
      return index + 1;
    case "--target":
      options.target = value as Target;
      return index + 1;
    case "--root":
      options.root = path.resolve(value);
      return index + 1;
    case "--transport":
      options.transport = value as Transport;
      return index + 1;
    case "--host":
      options.host = value;
      return index + 1;
    case "--port":
      options.port = Number(value);
      return index + 1;
    case "--service":
      options.service = true;
      return index;
    default:
      throw new Error(`Unknown argument: ${option}`);
  }
}
function validateOptions(options: MutableCheckOptions) {
  if (
    !["local", "global"].includes(options.scope) ||
    !["codex", "claude", "copilot"].includes(options.target) ||
    !["stdio", "http"].includes(options.transport)
  )
    throw new Error("Invalid --scope, --target, or --transport");
  if (
    !Number.isInteger(options.port) ||
    options.port < 1 ||
    options.port > 65_535
  )
    throw new Error("Invalid --port");
  if (options.service && options.transport !== "http")
    throw new Error("--service requires --transport http");
}
function clientHost(host: string) {
  if (host === "0.0.0.0") return "127.0.0.1";
  if (host === "::") return "::1";
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}
function endpointUrl(host: string, port: number) {
  const client = clientHost(host);
  return `http://${client.includes(":") ? `[${client}]` : client}:${port}/mcp`;
}
function parse(args: string[]): CheckOptions {
  const options: MutableCheckOptions = {
    host: "127.0.0.1",
    port: 3768,
    root: process.cwd(),
    scope: "local",
    service: false,
    target: "codex",
    transport: "stdio",
  };
  for (let index = 0; index < args.length; index += 1)
    index = applyOption(options, args, index);
  validateOptions(options);
  return { ...options, url: endpointUrl(options.host, options.port) };
}

const instructionsBegin = "<!-- ast-mcp:begin -->";
const instructionsEnd = "<!-- ast-mcp:end -->";
const expectedIntelligenceTools = [
  "graph_diff",
  "graph_explain",
  "graph_path",
  "graph_query",
  "index",
  "index_status",
  "retrieve",
  "workspace_open",
  "workspace_status",
] as const;

export interface McpSmokeResult {
  diagnostics?: { serverVersion: string; versionCheck: LatestVersionCheck };
  exposedTools: string[];
  initialized: boolean;
  selectedWorkspace: boolean;
  serverVersion?: string;
}

export function mcpStdioCommand(
  binary: string,
  platform: NodeJS.Platform = process.platform,
) {
  const invocation = commandForPlatform(binary, ["mcp"], platform);
  return [invocation.command, ...invocation.args];
}

type McpSmokeFailureKind = "timeout" | "transport";

class McpSmokeFailure extends Error {
  constructor(
    readonly kind: McpSmokeFailureKind,
    message: string,
  ) {
    super(message);
    this.name = "McpSmokeFailure";
  }
}

function mcpResponse(line: string): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new McpSmokeFailure("transport", "MCP smoke received malformed JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new McpSmokeFailure(
      "transport",
      "MCP smoke received an invalid protocol message",
    );
  const message = value as Record<string, unknown>;
  if (message.jsonrpc !== "2.0")
    throw new McpSmokeFailure(
      "transport",
      "MCP smoke received an invalid protocol version",
    );
  if (
    typeof message.method === "string" &&
    message.id === undefined &&
    !("result" in message) &&
    !("error" in message)
  )
    return undefined;
  const error = message.error;
  const validError =
    error &&
    typeof error === "object" &&
    Number.isInteger((error as Record<string, unknown>).code) &&
    typeof (error as Record<string, unknown>).message === "string";
  if (
    typeof message.id !== "number" ||
    !Number.isInteger(message.id) ||
    "method" in message ||
    "result" in message === "error" in message ||
    ("error" in message && !validError)
  )
    throw new McpSmokeFailure(
      "transport",
      "MCP smoke received an invalid protocol response",
    );
  return message;
}

async function mcpDeadline<T>(
  pending: Promise<T>,
  timeoutMs: number,
  fallback: () => T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<T>((resolve, reject) => {
        timer = setTimeout(() => {
          try {
            resolve(fallback());
          } catch (error) {
            reject(error);
          }
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Stop the live MCP tree gracefully by default.
 * Force mode kills POSIX descendants even when their group leader has exited.
 * Windows cleanup requires a live leader because exited PIDs can be reused.
 */
async function terminateMcpProcess(
  processHandle: ReturnType<typeof Bun.spawn>,
  force = false,
) {
  const platform = process.platform;
  if (processHandle.exitCode !== null && (platform === "win32" || !force))
    return { exited: true, forced: false };
  let forcedOnWindows = false;
  if (platform === "win32") {
    try {
      const taskkill = Bun.spawn(
        ["taskkill.exe", "/PID", String(processHandle.pid), "/T", "/F"],
        { stderr: "ignore", stdin: "ignore", stdout: "ignore" },
      );
      forcedOnWindows =
        (await mcpDeadline<number | undefined>(
          taskkill.exited,
          500,
          () => undefined,
        )) === 0;
      if (taskkill.exitCode === null) taskkill.kill();
    } catch {
      if (processHandle.exitCode === null) {
        processHandle.kill();
        forcedOnWindows = true;
      }
    }
  } else {
    try {
      process.kill(-processHandle.pid, force ? "SIGKILL" : "SIGTERM");
    } catch {
      if (processHandle.exitCode === null)
        processHandle.kill(force ? "SIGKILL" : "SIGTERM");
    }
  }
  const stopped = await mcpDeadline(
    processHandle.exited.then(() => true),
    500,
    () => false,
  );
  if (!stopped && processHandle.exitCode === null) {
    if (platform !== "win32") {
      try {
        process.kill(-processHandle.pid, "SIGKILL");
      } catch {
        processHandle.kill("SIGKILL");
      }
    } else processHandle.kill("SIGKILL");
  }
  const exited = await mcpDeadline(
    processHandle.exited.then(() => true),
    500,
    () => false,
  );
  return {
    exited,
    forced:
      forcedOnWindows ||
      processHandle.signalCode === "SIGTERM" ||
      processHandle.signalCode === "SIGKILL",
  };
}

/** Describe an identity mismatch without exposing checkout or Git paths. */
function workspaceSelectionFailure(field: string, relationship: string): Error {
  return new Error(
    `MCP smoke did not select the requested workspace: ${field} ${relationship}`,
  );
}

/** Derive the server-compatible anchor within the remaining smoke deadline. */
async function expectedWorkspaceAnchor(root: string, timeoutMs: number) {
  try {
    statSync(path.join(root, ".git"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return root;
    throw workspaceSelectionFailure(
      "canonicalRootAnchor",
      "could not inspect the selected checkout",
    );
  }
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("GIT_"))
      environment[name] = value;
  }
  environment.GIT_OPTIONAL_LOCKS = "0";
  let child: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    child = Bun.spawn(
      [
        "git",
        "rev-parse",
        "--is-inside-work-tree",
        "--path-format=absolute",
        "--git-common-dir",
      ],
      {
        cwd: root,
        detached: process.platform !== "win32",
        env: environment,
        stderr: "ignore",
        stdin: "ignore",
        stdout: "pipe",
      },
    );
  } catch {
    throw workspaceSelectionFailure(
      "canonicalRootAnchor",
      "could not derive the expected repository anchor",
    );
  }
  const output = (async () => {
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return text + decoder.decode();
        bytes += chunk.value.byteLength;
        if (bytes > 128 * 1024) {
          await reader.cancel();
          throw new Error("Git workspace identity exceeded its output limit");
        }
        text += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
  })();
  try {
    const [code, text] = await mcpDeadline(
      Promise.all([child.exited, output]),
      Math.max(1, timeoutMs),
      () => {
        throw new Error("Git workspace identity timed out");
      },
    );
    const [insideWorkTree, ...commonLines] = text.trim().split(/\r?\n/);
    if (insideWorkTree !== "true") return root;
    const commonDirectory = commonLines.join("\n");
    if (
      code !== 0 ||
      !path.isAbsolute(commonDirectory) ||
      /[\r\n]/.test(commonDirectory)
    )
      throw new Error("Git workspace identity was invalid");
    const canonicalCommon = realpathSync.native(commonDirectory);
    return path.basename(canonicalCommon) === ".git"
      ? path.dirname(canonicalCommon)
      : root;
  } catch {
    throw workspaceSelectionFailure(
      "canonicalRootAnchor",
      "could not derive the expected repository anchor",
    );
  } finally {
    const termination = await terminateMcpProcess(child, true);
    if (!termination.exited)
      // eslint-disable-next-line no-unsafe-finally -- Fail the smoke check if the owned process cannot be reaped.
      throw workspaceSelectionFailure(
        "canonicalRootAnchor",
        "repository inspection did not terminate",
      );
  }
}

/** Initialize MCP, verify tools and checkout identity, then reap owned processes. */
export async function smokeMcpStdio(
  binary: string,
  root: string,
  timeoutMs = 15_000,
  args: string[] = ["mcp"],
): Promise<McpSmokeResult> {
  const invocation = commandForPlatform(binary, args);
  const process = Bun.spawn([invocation.command, ...invocation.args], {
    cwd: root,
    detached: globalThis.process.platform !== "win32",
    env: {
      ...Bun.env,
      AST_MCP_PROJECT_ROOT: root,
      AST_MCP_ROOTS: root,
    },
    stderr: "pipe",
    stdin: "pipe",
    stdout: "pipe",
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  });
  const stderrDrain = (async () => {
    const reader = process.stderr.getReader();
    const decoder = new TextDecoder();
    let diagnostic = "";
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return (diagnostic + decoder.decode()).slice(-8_192);
        diagnostic = (
          diagnostic + decoder.decode(chunk.value, { stream: true })
        ).slice(-8_192);
      }
    } finally {
      reader.releaseLock();
    }
  })().catch(() => "");
  const deadline = Date.now() + timeoutMs;
  const responses = new Map<number, Record<string, unknown>>();
  const requestIds = new Set<number>();
  const reader = process.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  const send = async (message: Record<string, unknown>) => {
    try {
      if (typeof message.id === "number") requestIds.add(message.id);
      process.stdin.write(`${JSON.stringify(message)}\n`);
      await mcpDeadline(
        Promise.resolve(process.stdin.flush()),
        Math.max(1, deadline - Date.now()),
        () => {
          throw new McpSmokeFailure("timeout", "MCP smoke timed out");
        },
      );
    } catch (error) {
      if (error instanceof McpSmokeFailure) throw error;
      throw new McpSmokeFailure("transport", "MCP smoke write failed");
    }
  };

  const readUntil = async (id: number): Promise<Record<string, unknown>> => {
    while (!responses.has(id)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        throw new McpSmokeFailure("timeout", "MCP smoke timed out");
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await mcpDeadline(reader.read(), remaining, () => {
          throw new McpSmokeFailure("timeout", "MCP smoke timed out");
        });
      } catch (error) {
        if (error instanceof McpSmokeFailure) throw error;
        throw new McpSmokeFailure("transport", "MCP smoke read failed");
      }
      if (chunk.done)
        throw new McpSmokeFailure(
          "transport",
          "MCP smoke ended before responding",
        );
      buffered += decoder.decode(chunk.value, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const value = mcpResponse(line);
        if (value) {
          const responseId = value.id as number;
          if (!requestIds.has(responseId) || responses.has(responseId))
            throw new McpSmokeFailure(
              "transport",
              "MCP smoke received an uncorrelated protocol response",
            );
          responses.set(responseId, value);
        }
      }
    }
    return responses.get(id) as Record<string, unknown>;
  };
  let optionalDiagnosticsTimedOut = false;
  let protocolFailed = false;
  let protocolError: unknown;
  let smokeResult!: McpSmokeResult;
  let shutdownError: Error | undefined;
  try {
    await send({
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "ast-mcp-check-install", version: "1" },
        protocolVersion: "2025-06-18",
      },
    });
    const initialize = await readUntil(1);
    if (!initialize.result) throw new Error("MCP initialize failed");
    await send({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {},
    });
    await send({ id: 2, jsonrpc: "2.0", method: "tools/list", params: {} });
    await send({
      id: 3,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { arguments: { directory: root }, name: "workspace_open" },
    });
    const listed = await readUntil(2);
    const opened = await readUntil(3);
    const result = listed.result as
      | { tools?: Array<{ name?: unknown }> }
      | undefined;
    const exposedTools = (result?.tools ?? [])
      .map((tool) => tool.name)
      .filter((name): name is string => typeof name === "string")
      .sort();
    const missing = expectedIntelligenceTools.filter(
      (name) => !exposedTools.includes(name),
    );
    if (missing.length)
      throw new Error(`MCP smoke is missing tools: ${missing.join(", ")}`);
    const openedResult = opened.result as
      | {
          structuredContent?: {
            data?: {
              workspace?: {
                canonicalRootAnchor?: unknown;
                checkoutRoot?: unknown;
                workspaceId?: unknown;
              };
            };
            ok?: unknown;
          };
        }
      | undefined;
    const openedWorkspace = openedResult?.structuredContent?.data?.workspace;
    const expectedRoot = path.resolve(root);
    if (opened.error || openedResult?.structuredContent?.ok !== true)
      throw workspaceSelectionFailure("workspace_open", "did not succeed");
    if (
      typeof openedWorkspace?.workspaceId !== "string" ||
      !openedWorkspace.workspaceId.startsWith("workspace:v1:")
    )
      throw workspaceSelectionFailure(
        "workspaceId",
        "expected a workspace identifier; observed missing or invalid value",
      );
    if (
      typeof openedWorkspace.checkoutRoot !== "string" ||
      !sameNativePath(openedWorkspace.checkoutRoot, expectedRoot)
    )
      throw workspaceSelectionFailure(
        "checkoutRoot",
        "expected selected checkout; observed " +
          (typeof openedWorkspace.checkoutRoot === "string"
            ? "different path"
            : "missing or invalid value"),
      );
    const expectedAnchor = await expectedWorkspaceAnchor(
      expectedRoot,
      deadline - Date.now(),
    );
    if (
      typeof openedWorkspace.canonicalRootAnchor !== "string" ||
      !sameNativePath(openedWorkspace.canonicalRootAnchor, expectedAnchor)
    )
      throw workspaceSelectionFailure(
        "canonicalRootAnchor",
        "expected " +
          (sameNativePath(expectedAnchor, expectedRoot)
            ? "selected checkout"
            : "shared repository anchor") +
          "; observed " +
          (typeof openedWorkspace.canonicalRootAnchor !== "string"
            ? "missing or invalid value"
            : sameNativePath(openedWorkspace.canonicalRootAnchor, expectedRoot)
              ? "selected checkout"
              : "different path"),
      );
    const selectedWorkspace = true;
    const serverVersion = (
      initialize.result as { serverInfo?: { version?: unknown } }
    ).serverInfo?.version;
    smokeResult = {
      exposedTools,
      initialized: true,
      selectedWorkspace,
      serverVersion:
        typeof serverVersion === "string" &&
        compareVersions(serverVersion, serverVersion) !== undefined
          ? serverVersion
          : undefined,
    };
    if (exposedTools.includes("diagnostics")) {
      try {
        await send({
          id: 4,
          jsonrpc: "2.0",
          method: "tools/call",
          params: { name: "diagnostics", arguments: {} },
        });
        const diagnostic = await readUntil(4);
        const content = diagnostic.result as
          | {
              isError?: boolean;
              structuredContent?: {
                ok?: boolean;
                data?: {
                  server?: { version?: unknown };
                  versionCheck?: unknown;
                };
              };
            }
          | undefined;
        const data = content?.structuredContent?.data;
        if (
          !diagnostic.error &&
          !content?.isError &&
          content?.structuredContent?.ok === true &&
          isLatestVersionCheck(data?.versionCheck) &&
          typeof data?.server?.version === "string" &&
          compareVersions(data.server.version, data.server.version) !==
            undefined &&
          (smokeResult.serverVersion === undefined ||
            smokeResult.serverVersion === data.server.version) &&
          data.versionCheck.runningVersion === data.server.version
        )
          smokeResult.diagnostics = {
            serverVersion: data.server.version,
            versionCheck: data.versionCheck,
          };
      } catch (error) {
        if (!(error instanceof McpSmokeFailure) || error.kind !== "timeout")
          throw error;
        // A bounded optional timeout does not invalidate the completed core smoke.
        optionalDiagnosticsTimedOut = true;
      }
    }
  } catch (error) {
    protocolFailed = true;
    protocolError = error;
  } finally {
    try {
      process.stdin.end();
      const exitCode = await mcpDeadline<number | null>(
        process.exited,
        5_000,
        () => null,
      );
      if (exitCode === null) {
        const termination = await terminateMcpProcess(process);
        if (!termination.exited)
          shutdownError = new Error("MCP smoke process did not terminate");
        else if (!(optionalDiagnosticsTimedOut && termination.forced)) {
          const stoppedCode = await process.exited;
          shutdownError = new Error(
            termination.forced || stoppedCode === 0
              ? "MCP smoke shutdown exceeded five seconds"
              : `MCP smoke exited with code ${stoppedCode}`,
          );
        }
      } else if (exitCode !== 0) {
        const diagnostic = (await mcpDeadline(stderrDrain, 500, () => ""))
          .slice(-8_192)
          .trim();
        shutdownError = new Error(
          `MCP smoke exited with code ${exitCode}${diagnostic ? `: ${diagnostic}` : ""}`,
        );
      }
      if (process.exitCode !== null && globalThis.process.platform !== "win32")
        await terminateMcpProcess(process, true);
    } catch (error) {
      shutdownError = error instanceof Error ? error : new Error(String(error));
      await terminateMcpProcess(
        process,
        globalThis.process.platform !== "win32",
      ).catch(() => undefined);
    }
    await mcpDeadline(stderrDrain, 500, () => "");
  }
  if (protocolFailed) throw protocolError;
  if (shutdownError) throw shutdownError;
  return smokeResult;
}

type SourceLaunchReceipt = {
  projectRoot: string;
  runtime: string;
  script: string;
  version: 1;
};
async function sourceLaunchReceipt(
  root: string | undefined,
  home: string,
): Promise<SourceLaunchReceipt | undefined> {
  if (!root) return undefined;
  const digest = new Bun.CryptoHasher("sha256")
    .update(path.resolve(root))
    .digest("hex");
  try {
    const value = JSON.parse(
      await readFile(
        path.join(home, ".ast-mcp/installations", `local-${digest}.json`),
        "utf8",
      ),
    );
    if (
      value.version !== 1 ||
      typeof value.projectRoot !== "string" ||
      typeof value.runtime !== "string" ||
      typeof value.script !== "string" ||
      !path.isAbsolute(value.projectRoot) ||
      !path.isAbsolute(value.runtime) ||
      !path.isAbsolute(value.script) ||
      !sameNativePath(value.projectRoot, root) ||
      !isExecutable(value.runtime, process.platform) ||
      !statSync(value.script).isFile()
    )
      return undefined;
    return value;
  } catch {
    return undefined;
  }
}
const stdioLaunchArgs = [["mcp"], ["mcp", "--shared-stdio"]] as const;

async function matchingSourceLaunch(
  entry: McpEntry,
  root: string | undefined,
  home: string,
) {
  const receipt = await sourceLaunchReceipt(root, home);
  if (
    !receipt ||
    typeof entry.command !== "string" ||
    !path.isAbsolute(entry.command) ||
    !samePhysicalPath(entry.command, receipt.runtime, true) ||
    !Array.isArray(entry.args) ||
    typeof entry.args[0] !== "string" ||
    !path.isAbsolute(entry.args[0]) ||
    !samePhysicalPath(entry.args[0], receipt.script, true) ||
    typeof entry.cwd !== "string" ||
    !path.isAbsolute(entry.cwd) ||
    !sameNativePath(entry.cwd, receipt.projectRoot)
  )
    return undefined;
  const configured = entry.args.slice(1);
  const args = stdioLaunchArgs.find(
    (tail) =>
      configured.length === tail.length &&
      tail.every((argument, index) => configured[index] === argument),
  );
  return args
    ? { command: receipt.runtime, args: [receipt.script, ...args] }
    : undefined;
}

function* installedBinaryCandidates(root: string | undefined, home: string) {
  const names = ["ast-mcp", "ast-mcp-bun"].flatMap((name) =>
    executableNames(name, process.platform),
  );
  for (const discover of root ? [false] : [false, true]) {
    const directories = root
      ? [path.join(root, "node_modules/.bin")]
      : globalBinDirectories("ast-mcp", process.platform, home, discover);
    for (const candidate of directoryBinaryCandidates(directories, names)) {
      if (!isExecutable(candidate, process.platform)) continue;
      yield candidate;
      yield* npmNativeBinaries(candidate);
    }
  }
}

async function astMcpEntry(
  entry: unknown,
  root?: string,
  home = os.homedir(),
): Promise<boolean> {
  if (typeof entry !== "string") return false;
  const configured = root ? path.resolve(root, entry) : path.resolve(entry);
  for (const candidate of installedBinaryCandidates(root, home))
    if (sameNativePath(configured, candidate)) return true;
  return false;
}

function samePhysicalPath(left: string, right: string, filesOnly = false) {
  try {
    const configured = statSync(left, { bigint: true });
    const expected = statSync(right, { bigint: true });
    return (
      (!filesOnly || (configured.isFile() && expected.isFile())) &&
      configured.dev !== 0n &&
      configured.ino !== 0n &&
      configured.dev === expected.dev &&
      configured.ino === expected.ino
    );
  } catch {
    return false;
  }
}

function sameNativePath(left: string, right: string): boolean {
  if (process.platform === "win32") return samePhysicalPath(left, right);
  try {
    return (
      path.relative(realpathSync.native(left), realpathSync.native(right)) ===
      ""
    );
  } catch {
    return path.relative(path.resolve(left), path.resolve(right)) === "";
  }
}

async function expectedReference(name: "agents-guidance.md") {
  const bundled = path.resolve(import.meta.dir, "../references", name);
  return (await readFile(bundled, "utf8")).trim();
}

async function managedInstructions(file: string) {
  const content = await readFile(file, "utf8").catch(() => "");
  const begin = content.indexOf(instructionsBegin);
  const end = content.indexOf(
    instructionsEnd,
    begin + instructionsBegin.length,
  );
  if (begin < 0 || end < 0) return undefined;
  return content.slice(begin + instructionsBegin.length, end).trim();
}

async function instructionsCurrent(file: string) {
  return (
    (await managedInstructions(file)) ===
    (await expectedReference("agents-guidance.md"))
  );
}

async function hookCurrent(
  configFile: string,
  event: "PreToolUse" | "preToolUse",
  root: string | undefined,
  home: string,
) {
  const config = Bun.JSONC.parse(
    await readFile(configFile, "utf8").catch(() => "{}"),
  );
  const hostConfig = config as Record<string, any>;
  const entries = Array.isArray(hostConfig.hooks?.[event])
    ? hostConfig.hooks[event]
    : [];
  type Hook = { command?: unknown; type?: unknown };
  const hooks: Hook[] =
    event === "preToolUse"
      ? entries
      : entries.flatMap((item: { hooks?: Hook[] }) => item.hooks ?? []);
  const managed: Array<{ command: string; entry: string; verified: boolean }> =
    [];
  for (const hook of hooks) {
    const command = hook?.command;
    const entry = managedAstMcpHookEntry(command);
    if (typeof command !== "string" || entry === undefined) continue;
    const packageHook = isPackageHookEntry(entry);
    if (
      packageHook &&
      (hook.type !== "command" ||
        command !== `${JSON.stringify(entry)} hook` ||
        !(await astMcpEntry(entry, root, home)))
    )
      continue;
    managed.push({ command, entry, verified: packageHook });
  }
  if (managed.length !== 1) return false;
  const [{ command, entry, verified }] = managed;
  if (
    verified ||
    (command === `${JSON.stringify(entry)} hook` &&
      (await astMcpEntry(entry, root, home)))
  )
    return true;
  const receipt = await sourceLaunchReceipt(root, home);
  return (
    receipt !== undefined &&
    samePhysicalPath(
      root ? path.resolve(root, entry) : entry,
      receipt.script,
      true,
    ) &&
    command ===
      `${JSON.stringify(receipt.runtime)} ${JSON.stringify(receipt.script)} hook`
  );
}

type McpEntry = {
  args?: unknown[];
  command?: unknown;
  cwd?: unknown;
  env?: Record<string, unknown>;
  tools?: unknown;
  type?: unknown;
  url?: unknown;
};
function httpJsonMcpCurrent(
  entry: McpEntry | undefined,
  type: "local" | "stdio" | undefined,
  url: string | undefined,
) {
  return (
    entry?.type === "http" &&
    entry.url === url &&
    (type !== "local" || Array.isArray(entry.tools))
  );
}
async function stdioCommandCurrent(
  entry: McpEntry | undefined,
  root?: string,
  home = os.homedir(),
) {
  return (await matchingStdioBinary(entry, root, home)) !== undefined;
}

function sameCommand(left: unknown, right: string) {
  if (typeof left !== "string") return false;
  if (!path.isAbsolute(left) || !path.isAbsolute(right)) return left === right;
  return sameNativePath(left, right);
}

function batchAliasPath(commandLine: string) {
  const match =
    /^call (?:(?:"([^"\0\r\n%!^]+)")|([A-Za-z0-9_./:\\=-]+)) mcp( --shared-stdio)?$/u.exec(
      commandLine,
    );
  return match
    ? { path: match[1] ?? match[2], shared: match[3] !== undefined }
    : undefined;
}

export function stdioArgsMatch(
  configured: unknown[],
  expected: string[],
  platform: NodeJS.Platform = process.platform,
) {
  if (configured.length !== expected.length) return false;
  return configured.every((argument, index) => {
    if (argument === expected[index]) return true;
    if (
      platform !== "win32" ||
      index !== expected.length - 1 ||
      typeof argument !== "string"
    )
      return false;
    const actualAlias = batchAliasPath(argument);
    const expectedAlias = batchAliasPath(expected[index] as string);
    return (
      actualAlias !== undefined &&
      expectedAlias !== undefined &&
      actualAlias.shared === expectedAlias.shared &&
      path.win32.normalize(actualAlias.path).toLowerCase() ===
        path.win32.normalize(expectedAlias.path).toLowerCase()
    );
  });
}

function sameBatchAliasFile(
  configuredArgument: unknown,
  candidate: string,
  root?: string,
) {
  if (typeof configuredArgument !== "string") return false;
  const configuredAlias = batchAliasPath(configuredArgument)?.path;
  if (!configuredAlias) return false;
  return samePhysicalPath(
    root ? path.resolve(root, configuredAlias) : configuredAlias,
    candidate,
    true,
  );
}

async function matchingStdioBinary(
  entry: McpEntry | undefined,
  root?: string,
  home = os.homedir(),
) {
  if (!entry || !Array.isArray(entry.args)) return undefined;
  for (const binary of installedBinaryCandidates(root, home)) {
    const configured = root
      ? `./${path.relative(root, binary).split(path.sep).join("/")}`
      : binary;
    for (const args of stdioLaunchArgs) {
      const expected = commandForPlatform(configured, [...args]);
      if (
        sameCommand(entry.command, expected.command) &&
        stdioArgsMatch(entry.args, expected.args) &&
        (entry.args.every(
          (argument, index) => argument === expected.args[index],
        ) ||
          sameBatchAliasFile(entry.args.at(-1), binary, root))
      )
        return { command: binary, args: [...args] };
    }
  }
  return matchingSourceLaunch(entry, root, home);
}

function entryTypeCurrent(
  entry: McpEntry,
  type: "local" | "stdio" | undefined,
) {
  if (!type) return true;
  if (entry.type !== type) return false;
  return type !== "local" || Array.isArray(entry.tools);
}

function entryRootCurrent(entry: McpEntry, _root: string | undefined) {
  return Object.keys(entry.env ?? {}).length === 0;
}

function stdioMetadataCurrent(
  entry: McpEntry,
  root: string | undefined,
  type: "local" | "stdio" | undefined,
) {
  return entryTypeCurrent(entry, type) && entryRootCurrent(entry, root);
}

async function stdioJsonMcpCurrent(
  entry: McpEntry | undefined,
  root: string | undefined,
  type: "local" | "stdio" | undefined,
  home: string,
) {
  return (
    (await stdioCommandCurrent(entry, root, home)) &&
    stdioMetadataCurrent(entry as McpEntry, root, type)
  );
}
async function jsonMcpCurrent(
  file: string,
  section: "mcpServers" | "servers",
  root?: string,
  type?: "local" | "stdio",
  transport: Transport = "stdio",
  url?: string,
  home = os.homedir(),
) {
  const value = Bun.JSONC.parse(await readFile(file, "utf8").catch(() => "{}"));
  const hostConfig = value as Record<string, any>;
  const entry: McpEntry | undefined = hostConfig[section]?.["ast-mcp"];
  return transport === "http"
    ? httpJsonMcpCurrent(entry, type, url)
    : stdioJsonMcpCurrent(entry, root, type, home);
}

function codexHttpMcpCurrent(block: string, url: string | undefined) {
  return (
    block.includes("[mcp_servers.ast-mcp]") &&
    block.includes(`url = ${JSON.stringify(url)}`) &&
    !block.includes("command =")
  );
}
async function codexStdioMcpCurrent(
  block: string,
  root: string | undefined,
  home: string,
) {
  const command = block.match(/command = (".*")/);
  const args = block.match(/^args = (\[.*\])$/m);
  const cwd = block.match(/^cwd = (".*")$/m);
  if (
    !block.includes("[mcp_servers.ast-mcp]") ||
    !command ||
    !args ||
    !(await stdioCommandCurrent(
      {
        args: JSON.parse(args[1]),
        command: JSON.parse(command[1]),
        cwd: cwd ? JSON.parse(cwd[1]) : undefined,
      },
      root,
      home,
    ))
  )
    return false;
  return !block.includes("AST_MCP_PROJECT_ROOT") && !block.includes("env =");
}
async function codexMcpCurrent(
  file: string,
  root?: string,
  transport: Transport = "stdio",
  url?: string,
  home = os.homedir(),
) {
  const content = await readFile(file, "utf8").catch(() => "");
  if (
    content.match(/# ast-mcp:begin/g)?.length !== 1 ||
    content.match(/# ast-mcp:end/g)?.length !== 1
  )
    return false;
  const block =
    content.match(/# ast-mcp:begin\n([\s\S]*?)# ast-mcp:end/)?.[1] ?? "";
  return transport === "http"
    ? codexHttpMcpCurrent(block, url)
    : codexStdioMcpCurrent(block, root, home);
}

type InstallChecks = Record<string, boolean>;
async function codexChecks(
  options: CheckOptions,
  home: string,
  global: boolean,
): Promise<InstallChecks> {
  const base = global
    ? path.resolve(process.env.CODEX_HOME || path.join(home, ".codex"))
    : path.join(options.root, ".codex");
  const [mcp, hook, instructions] = await Promise.all([
    codexMcpCurrent(
      path.join(base, "config.toml"),
      global ? undefined : options.root,
      options.transport,
      options.url,
      home,
    ),
    hookCurrent(
      path.join(base, "hooks.json"),
      "PreToolUse",
      global ? undefined : options.root,
      home,
    ),
    instructionsCurrent(
      global
        ? path.join(base, "AGENTS.md")
        : path.join(options.root, "AGENTS.md"),
    ),
  ]);
  return { hook, instructions, mcp };
}
async function claudeChecks(
  options: CheckOptions,
  home: string,
  global: boolean,
): Promise<InstallChecks> {
  const base = global
    ? path.join(home, ".claude")
    : path.join(options.root, ".claude");
  const [mcp, hook, instructions] = await Promise.all([
    jsonMcpCurrent(
      global
        ? path.join(home, ".claude.json")
        : path.join(options.root, ".mcp.json"),
      "mcpServers",
      global ? undefined : options.root,
      undefined,
      options.transport,
      options.url,
      home,
    ),
    hookCurrent(
      path.join(base, "settings.json"),
      "PreToolUse",
      global ? undefined : options.root,
      home,
    ),
    instructionsCurrent(
      global
        ? path.join(base, "CLAUDE.md")
        : path.join(options.root, "AGENTS.md"),
    ),
  ]);
  return { hook, instructions, mcp };
}
async function copilotChecks(
  options: CheckOptions,
  home: string,
  global: boolean,
): Promise<InstallChecks> {
  const base = global
    ? path.join(home, ".copilot")
    : path.join(options.root, ".github");
  const [mcp, hook, instructions] = await Promise.all([
    jsonMcpCurrent(
      global
        ? path.join(base, "mcp-config.json")
        : path.join(options.root, ".github/mcp.json"),
      "mcpServers",
      global ? undefined : options.root,
      "local",
      options.transport,
      options.url,
      home,
    ),
    hookCurrent(
      path.join(base, "hooks/ast-mcp.json"),
      "preToolUse",
      global ? undefined : options.root,
      home,
    ),
    instructionsCurrent(
      global
        ? path.join(base, "copilot-instructions.md")
        : path.join(options.root, "AGENTS.md"),
    ),
  ]);
  const checks: InstallChecks = { hook, instructions, mcp };
  if (!global)
    checks.vscode = await jsonMcpCurrent(
      path.join(options.root, ".vscode/mcp.json"),
      "servers",
      options.root,
      "stdio",
      options.transport,
      options.url,
      home,
    );
  return checks;
}
function targetChecks(options: CheckOptions, home: string, global: boolean) {
  if (options.target === "codex") return codexChecks(options, home, global);
  if (options.target === "claude") return claudeChecks(options, home, global);
  return copilotChecks(options, home, global);
}

async function configuredStdioCommand(
  options: CheckOptions,
  home: string,
  global: boolean,
): Promise<{ command: string; args: string[] } | undefined> {
  let entry: McpEntry | undefined;
  if (options.target === "codex") {
    const base = global
      ? path.resolve(process.env.CODEX_HOME || path.join(home, ".codex"))
      : path.join(options.root, ".codex");
    const content = await readFile(
      path.join(base, "config.toml"),
      "utf8",
    ).catch(() => "");
    const block =
      content.match(/# ast-mcp:begin\n([\s\S]*?)# ast-mcp:end/)?.[1] ?? "";
    const command = block.match(/command = (".*")/)?.[1];
    const args = block.match(/^args = (\[.*\])$/m)?.[1];
    const cwd = block.match(/^cwd = (".*")$/m)?.[1];
    if (command && args)
      entry = {
        args: JSON.parse(args),
        command: JSON.parse(command),
        cwd: cwd ? JSON.parse(cwd) : undefined,
      };
  } else {
    const file =
      options.target === "claude"
        ? global
          ? path.join(home, ".claude.json")
          : path.join(options.root, ".mcp.json")
        : global
          ? path.join(home, ".copilot/mcp-config.json")
          : path.join(options.root, ".github/mcp.json");
    const value = Bun.JSONC.parse(
      await readFile(file, "utf8").catch(() => "{}"),
    );
    const hostConfig = value as Record<string, any>;
    entry = hostConfig.mcpServers?.["ast-mcp"];
  }
  return matchingStdioBinary(entry, global ? undefined : options.root, home);
}

function serviceFile(options: CheckOptions, home: string) {
  const digest = new Bun.CryptoHasher("sha256")
    .update(path.resolve(options.root))
    .digest("hex")
    .slice(0, 12);
  const id = options.scope === "global" ? "ast-mcp" : `ast-mcp-${digest}`;
  return process.platform === "darwin"
    ? path.join(home, "Library/LaunchAgents", `com.mwillbanks.${id}.plist`)
    : path.join(home, ".config/systemd/user", `${id}.service`);
}
function decodeServiceXml(value: string) {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}
function serviceLaunch(
  content: string,
): { args: string[]; cwd: string } | undefined {
  try {
    if (process.platform === "darwin") {
      const array = content.match(
        /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/,
      )?.[1];
      const cwd = content.match(
        /<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/,
      )?.[1];
      if (
        array === undefined ||
        cwd === undefined ||
        array.replace(/<string>[^<]*<\/string>/g, "").trim()
      )
        return undefined;
      return {
        args: [...array.matchAll(/<string>([^<]*)<\/string>/g)].map((match) =>
          decodeServiceXml(match[1]),
        ),
        cwd: decodeServiceXml(cwd),
      };
    }
    const line = content.match(/^ExecStart=(.*)$/m)?.[1];
    const cwd = content.match(/^WorkingDirectory=("(?:\\.|[^"\\])*")$/m)?.[1];
    if (line === undefined || cwd === undefined) return undefined;
    const quoted = /"(?:\\.|[^"\\])*"/g;
    const tokens = [...line.matchAll(quoted)].map((match) => match[0]);
    if (tokens.join(" ") !== line) return undefined;
    return {
      args: tokens.map((token) => JSON.parse(token) as string),
      cwd: JSON.parse(cwd) as string,
    };
  } catch {
    return undefined;
  }
}
async function serviceCurrent(options: CheckOptions, home: string) {
  if (process.platform !== "darwin" && process.platform !== "linux")
    return false;
  const content = await readFile(serviceFile(options, home), "utf8").catch(
    () => "",
  );
  const launch = serviceLaunch(content);
  const root = options.scope === "local" ? options.root : undefined;
  if (
    !launch ||
    !path.isAbsolute(launch.cwd) ||
    !sameNativePath(launch.cwd, root ?? home)
  )
    return false;
  const tail = [
    "mcp",
    "--transport",
    "http",
    "--host",
    options.host,
    "--port",
    String(options.port),
  ];
  const equal = (actual: string[], expected: string[]) =>
    actual.length === expected.length &&
    actual.every((argument, index) => argument === expected[index]);
  const [command, ...args] = launch.args;
  if (!command) return false;
  if (await astMcpEntry(command, root, home)) return equal(args, tail);
  const receipt = await sourceLaunchReceipt(root, home);
  return (
    receipt !== undefined &&
    path.isAbsolute(command) &&
    samePhysicalPath(command, receipt.runtime, true) &&
    args[0] !== undefined &&
    path.isAbsolute(args[0]) &&
    samePhysicalPath(args[0], receipt.script, true) &&
    equal(args.slice(1), tail)
  );
}
function installOperation(checks: InstallChecks) {
  if (Object.values(checks).every(Boolean)) return "none" as const;
  const managedSurfaces = Object.values(checks);
  return managedSurfaces.some(Boolean)
    ? ("update" as const)
    : ("install" as const);
}
function commandSuffix(options: CheckOptions, _global: boolean) {
  return `--scope ${options.scope} --target ${options.target}${options.transport === "http" ? ` --transport http --host ${JSON.stringify(options.host)} --port ${options.port}` : ""}${options.service ? " --service" : ""}`;
}
function installCommands(options: CheckOptions, global: boolean) {
  const suffix = commandSuffix(options, global);
  const updateCommand = global
    ? `ast-mcp update ${suffix}`
    : `./node_modules/.bin/ast-mcp update ${suffix}`;
  return {
    installCommand: global
      ? `bun add --global @mwillbanks/ast-mcp && ast-mcp install ${suffix}`
      : `bun add --dev @mwillbanks/ast-mcp && ./node_modules/.bin/ast-mcp install ${suffix}`,
    repairCommand: global
      ? `bun add --global @mwillbanks/ast-mcp && ${updateCommand}`
      : `bun add --dev @mwillbanks/ast-mcp && ${updateCommand}`,
    uninstallCommand: global
      ? `ast-mcp uninstall ${suffix}`
      : `./node_modules/.bin/ast-mcp uninstall ${suffix}`,
    updateCommand,
  };
}
export async function checkInstall(
  args = process.argv.slice(2),
  home = os.homedir(),
  context: { fetch?: typeof fetch } = {},
) {
  const options = parse(args);
  const global = options.scope === "global";
  const checks = await targetChecks(options, home, global);
  let smoke: McpSmokeResult | null = null;
  let smokeError: string | null = null;
  if (
    checks.mcp &&
    options.transport === "stdio" &&
    process.env.AST_MCP_CHECK_INSTALL_SKIP_SMOKE !== "1"
  ) {
    const binary = await configuredStdioCommand(options, home, global);
    if (binary) {
      try {
        smoke = await smokeMcpStdio(
          binary.command,
          options.root,
          15_000,
          binary.args,
        );
      } catch (error) {
        smokeError = error instanceof Error ? error.message : String(error);
        checks.mcp = false;
      }
    } else {
      smokeError = "No platform-compatible ast-mcp executable was found";
      checks.mcp = false;
    }
  }
  if (options.service) checks.service = await serviceCurrent(options, home);
  const installed = Object.values(checks).every(Boolean);
  const operation = installOperation(checks);
  const commands = installCommands(options, global);
  const versionCheck =
    smoke?.diagnostics?.versionCheck ??
    (await checkLatestVersion(smoke?.serverVersion ?? "unknown", {
      fetch: context.fetch,
    }));
  return {
    checks,
    diagnostics: {
      versionCheck,
      connectedServerVersion:
        smoke?.diagnostics?.serverVersion ?? smoke?.serverVersion ?? "unknown",
      activeHostPolicy: "unknown",
      guidance:
        options.target === "codex"
          ? [
              "Disk MCP settings do not establish the live session approval policy.",
              "Codex Desktop Full access can override granular disk settings with approval_policy=never.",
              "Per-tool approval does not authorize the separate AST-MCP filesystem challenge.",
              "Run ast-mcp doctor --target codex and select an elicitation-capable session policy.",
            ]
          : [
              "Run live MCP diagnostics to inspect the connected client and approval capabilities.",
            ],
    },
    intelligence: {
      engine: "lancedb",
      federationDefault: false,
      generationDefault: false,
      placementDefault: "global",
      retrievalSemanticDefault: false,
    },
    installCommand: commands.installCommand,
    installed,
    needsUpdate: operation === "update",
    operation,
    recommendedCommand:
      operation === "update"
        ? commands.updateCommand
        : operation === "install"
          ? commands.installCommand
          : undefined,
    repairCommand: commands.repairCommand,
    smoke,
    smokeError,
    uninstallCommand: commands.uninstallCommand,
    updateCommand: commands.updateCommand,
    ...options,
  };
}
export async function runCheckInstallCli(args = process.argv.slice(2)) {
  process.stdout.write(`${JSON.stringify(await checkInstall(args))}\n`);
}
if (import.meta.main) await runCheckInstallCli();
