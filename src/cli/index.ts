import { version } from "../../package.json";
import { CliOutputUsageError, parseOutputArguments } from "./output";

export interface CliHandlers {
  config(args: string[]): Promise<number | undefined> | Promise<void>;
  doctor?(args: string[]): Promise<number | undefined> | Promise<void>;
  hook(): Promise<number>;
  skills?(args: string[]): Promise<void>;
  installer(args: string[]): Promise<void>;
  mcp(args: string[]): Promise<number | undefined> | Promise<void>;
  pm?(args: string[]): Promise<number | undefined>;
  stderr?(text: string): void;
  stdinIsTTY?: boolean;
  stdout?(text: string): void;
}

const rootHelp = `ast-mcp - AST-aware Model Context Protocol server\n\nUsage:\n  ast-mcp <command> [options]\n\nCommands:\n  config       Validate, display, or migrate ast-mcp.toml configuration\n  doctor       Diagnose host setup, approvals, and release currency\n  install      Configure ast-mcp for one or more supported hosts\n  update       Refresh an existing ast-mcp configuration\n  uninstall    Remove ast-mcp-managed configuration\n  mcp          Start the stdio or Streamable HTTP MCP server\n  pm           List, install, or diagnose native language packs\n  skills       Export or update manually installed skills\n  hook         Run the pre-tool-use filesystem guard\n  help         Display help for a command\n\nOptions:\n      --output <format>  Output: human, json, yaml, or toml
      --version          Display the installed AST-MCP version
  -h, --help   Display help\n\nRun "ast-mcp help <command>" for command-specific help.\n`;

const installerOptions = `Options:\n  -s, --scope <scope>       Installation scope: local or global (default: local)\n  -t, --target <target>     Host: codex, claude, copilot, or all (default: all)\n  -r, --root <path>         Deprecated root override (default: current directory)\n      --transport <mode>    MCP transport: stdio or http (default: stdio)\n      --host <address>      HTTP bind host (default: layered configuration)\n      --port <number>       HTTP bind port (default: layered configuration)\n      --service             Install and start a managed user HTTP service\n      --no-service          Stop and remove a managed user HTTP service\n      --output <format>     Output: human, json, yaml, or toml\n  -h, --help                Display help\n`;

const commandHelp: Record<string, string> = {
  doctor: `Usage:\n  ast-mcp doctor [options]\n\nInspect local setup and check the latest stable release without changing configuration. Active host policy remains unknown unless the host supplies it.\n\nOptions:\n      --scope <scope>    Installation scope: local or global (default: local)\n      --target <host>    Host: auto, codex, claude, or copilot (default: auto)\n      --root <path>      Project directory (default: current directory)\n      --profile <name>   Inspect a Codex profile from disk\n      --output <format>  Output: human, json, yaml, or toml\n  -h, --help             Display help\n`,
  skills: `Usage:\n  ast-mcp skills <export|update> <destination> [--output <format>]\n\nExport preserves existing files. Update refreshes unchanged managed files and preserves customizations. Conflicts return a nonzero exit. Both commands track file hashes in .ast-mcp-export.json. MCP Skills clients load skills directly; installation does not write skills to disk.\n`,
  config: `Usage:\n  ast-mcp config <validate|show|migrate> [options]\n\nValidate, display, or migrate layered ast-mcp.toml configuration. Migration previews by default and never rewrites automatically.\n\nOptions:\n  -r, --root <path>  Deprecated root or migration target directory\n      --file <path>  Migrate an explicit configuration file\n      --global       Migrate the user-global configuration\n      --to <version> Migration target version (currently 2)\n      --check        Exit 2 when migration is required\n      --write        Atomically write the migration\n      --no-backup    Do not create the default v1 backup\n      --output <format> Output: human, json, yaml, or toml\n  -h, --help         Display help\n`,
  hook: `Usage:\n  ast-mcp hook\n\nRun the pre-tool-use filesystem guard. Hook input is read from stdin.\n\nOptions:\n  -h, --help   Display help\n`,
  install: `Usage:\n  ast-mcp install [options]\n\nConfigure ast-mcp for supported hosts.\n\n${installerOptions}`,
  mcp: `Usage:\n  ast-mcp mcp [options]\n\nStart the MCP server. Stdio is the default; HTTP listens on the layered configuration unless flags override it.\n\nOptions:\n      --transport <mode>  MCP transport: stdio or http (default: stdio)\n      --host <address>    HTTP bind host\n      --port <number>     HTTP bind port\n      --debug             Write private local diagnostics (off by default)\n      --supervise         Monitor one HTTP child and exit on stalled progress\n      --allow-language-pack-downloads  Allow first-use native pack installation\n      --allow-project-language-packs   Authorize the configured checkout pack store\n  -h, --help              Display help\n\nExamples:\n  ast-mcp mcp --debug\n  ast-mcp mcp --transport http --debug\n`,
  pm: `Usage:\n  ast-mcp pm list [--output <format>]\n  ast-mcp pm install <python|go|sql> [--offline] [--output <format>]\n  ast-mcp pm doctor [--output <format>]\n\nInstall verified native packs in AST-MCP storage with package scripts disabled. Use --allow-project-language-packs to authorize a configured project store.\n`,
  uninstall: `Usage:\n  ast-mcp uninstall [options]\n\nRemove ast-mcp-managed configuration while preserving shared host files.\n\n${installerOptions}`,
  update: `Usage:\n  ast-mcp update [options]\n\nRefresh managed configuration. Existing manual skills are preserved.\n\n${installerOptions}`,
};

export function getCliHelp(): string;
export function getCliHelp(command: keyof typeof commandHelp): string;
export function getCliHelp(command: string): string | undefined;
export function getCliHelp(command?: string) {
  return command && Object.hasOwn(commandHelp, command)
    ? commandHelp[command]
    : command
      ? undefined
      : rootHelp;
}

function writeHelp(handlers: CliHandlers, command?: string) {
  const output =
    command === undefined ? getCliHelp() : (getCliHelp(command) ?? rootHelp);
  if (handlers.stdout) handlers.stdout(output);
  else process.stdout.write(output);
}

function usageError(handlers: CliHandlers, message: string, command?: string) {
  const help =
    command === undefined ? getCliHelp() : (getCliHelp(command) ?? rootHelp);
  const output = `ast-mcp: ${message}\n\n${help}`;
  if (handlers.stderr) handlers.stderr(output);
  else process.stderr.write(output);
  return 1;
}

function runHelpCommand(rest: string[], handlers: CliHandlers) {
  const [topic, ...extra] = rest;
  if (extra.length > 0)
    return usageError(handlers, `Unexpected argument: ${extra[0]}`);
  if (topic && !Object.hasOwn(commandHelp, topic))
    return usageError(handlers, `Unknown command: ${topic}`);
  writeHelp(handlers, topic);
  return 0;
}

async function runMcpCommand(rest: string[], handlers: CliHandlers) {
  try {
    const status = await handlers.mcp(rest);
    return typeof status === "number" ? status : undefined;
  } catch (error) {
    if (error instanceof Error && error.name === "McpUsageError")
      return usageError(handlers, error.message, "mcp");
    throw error;
  }
}

function runHookCommand(rest: string[], handlers: CliHandlers) {
  if (rest.length > 0)
    return usageError(
      handlers,
      `Unexpected argument for hook: ${rest[0]}`,
      "hook",
    );
  return handlers.hook();
}

function isCliUsageError(error: unknown): error is Error {
  if (!(error instanceof Error)) return false;
  return [
    "InstallerUsageError",
    "ConfigurationUsageError",
    "DoctorUsageError",
    "McpUsageError",
    "SkillsUsageError",
    "CliOutputUsageError",
    "LanguagePackUsageError",
  ].includes(error.name);
}

async function runConfiguredCommand(
  command: string,
  rest: string[],
  handlers: CliHandlers,
): Promise<number | undefined> {
  try {
    if (command === "doctor") {
      if (!handlers.doctor) throw new Error("Doctor command is unavailable");
      const result = await handlers.doctor(rest);
      return typeof result === "number" ? result : undefined;
    }
    if (command === "pm") {
      if (!handlers.pm) throw new Error("Language pack command is unavailable");
      return await handlers.pm(rest);
    }
    if (command === "skills") {
      if (!handlers.skills) throw new Error("Skills command is unavailable");
      await handlers.skills(rest);
      return undefined;
    }
    if (command === "config") {
      const result = await handlers.config(rest);
      return typeof result === "number" ? result : undefined;
    }
    await handlers.installer([command, ...rest]);
    return undefined;
  } catch (error) {
    if (isCliUsageError(error))
      return usageError(handlers, error.message, command);
    throw error;
  }
}

export async function runCli(
  args: string[],
  handlers: CliHandlers,
): Promise<number | undefined> {
  let parsed: ReturnType<typeof parseOutputArguments>;
  try {
    parsed = parseOutputArguments(args);
  } catch (error) {
    if (error instanceof CliOutputUsageError)
      return usageError(handlers, error.message);
    throw error;
  }
  const [command, ...rest] = parsed.args;
  if ((command === "mcp" || command === "hook") && parsed.output !== undefined)
    return usageError(
      handlers,
      "--output is not supported for protocol commands",
      command,
    );
  if (!command || command === "--help" || command === "-h") {
    writeHelp(handlers);
    if (!command && (handlers.stdinIsTTY ?? process.stdin.isTTY) !== true) {
      const hint = 'hint: run "ast-mcp mcp" to start the MCP server\n';
      if (handlers.stderr) handlers.stderr(hint);
      else process.stderr.write(hint);
    }
    return 0;
  }
  if (command === "--version") {
    if (rest.length || parsed.output !== undefined)
      return usageError(handlers, "--version does not accept arguments");
    if (handlers.stdout) handlers.stdout(`${version}\n`);
    else process.stdout.write(`${version}\n`);
    return 0;
  }
  if (command === "help") return runHelpCommand(rest, handlers);
  if (!Object.hasOwn(commandHelp, command))
    return usageError(handlers, `Unknown command: ${command}`);
  if (rest.includes("--help") || rest.includes("-h")) {
    writeHelp(handlers, command);
    return 0;
  }
  if (command === "mcp") return runMcpCommand(rest, handlers);
  if (command === "hook") return runHookCommand(rest, handlers);
  return runConfiguredCommand(
    command,
    parsed.output === undefined ? rest : [...rest, "--output", parsed.output],
    handlers,
  );
}
