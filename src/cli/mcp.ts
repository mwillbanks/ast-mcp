import {
  transports,
  validateHttpHost,
  validateHttpPort,
} from "../installer/transport";
import { localFailure, openDebugLog } from "../runtime/debug-log";
import { enableRuntimePressure } from "../runtime/pressure";

interface HttpOptions {
  host?: string;
  port?: number;
  debug?: boolean;
}
export interface McpCliRuntime {
  openLog?: typeof openDebugLog;
  http?(options: HttpOptions): Promise<{ url: URL }>;
  stdio?(debug: boolean): Promise<void>;
  supervisedChild?: boolean;
  supervise?(options: HttpOptions): Promise<number>;
}

function mcpUsageError(message: string) {
  const error = new Error(message);
  error.name = "McpUsageError";
  return error;
}

function valueAfter(args: string[], index: number) {
  const value = args[index + 1];
  if (!value || value.startsWith("-"))
    throw mcpUsageError(`Missing value for ${args[index] ?? "option"}`);
  return value;
}

interface ParsedMcpOptions {
  host?: string;
  port?: number;
  transport: "stdio" | "http";
  supervise?: boolean;
  debug?: boolean;
}

function normalizedMcpTokens(args: string[]) {
  return args.flatMap((token) => {
    const match = /^(--(?:transport|host|port))=(.*)$/.exec(token);
    return match ? [match[1] as string, match[2] as string] : [token];
  });
}

function parsedPort(raw: string) {
  if (!/^\d+$/.test(raw))
    throw mcpUsageError(
      `Invalid HTTP port "${raw}"; expected an integer from 0 through 65535`,
    );
  if (raw === "0") return 0;
  return validateHttpPort(Number(raw));
}

function parseMcpOptions(args: string[]): ParsedMcpOptions {
  const tokens = normalizedMcpTokens(args);
  const options: ParsedMcpOptions = { transport: "stdio" };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "--supervise") options.supervise = true;
    else if (token === "--debug") options.debug = true;
    else if (token === "--transport") {
      options.transport = valueAfter(
        tokens,
        index,
      ) as ParsedMcpOptions["transport"];
      index += 1;
    } else if (token === "--host") {
      options.host = valueAfter(tokens, index);
      index += 1;
    } else if (token === "--port") {
      options.port = parsedPort(valueAfter(tokens, index));
      index += 1;
    } else throw mcpUsageError(`Unknown option: ${token}`);
  }
  return options;
}

function validateMcpOptions(options: ParsedMcpOptions) {
  if (!transports.includes(options.transport))
    throw mcpUsageError(
      `Invalid transport "${options.transport}"; expected stdio or http`,
    );
  if (
    options.transport === "stdio" &&
    (options.host !== undefined ||
      options.port !== undefined ||
      options.supervise)
  )
    throw mcpUsageError(
      "--host, --port and --supervise require --transport http",
    );
}

export async function runMcpCli(args: string[], runtime: McpCliRuntime = {}) {
  const options = parseMcpOptions(args);
  validateMcpOptions(options);
  const debug = options.debug === true;
  const host =
    options.host === undefined ? undefined : validateHttpHost(options.host);
  const http = { host, port: options.port, ...(debug ? { debug } : {}) };
  if (options.transport === "stdio" && runtime.stdio)
    return runtime.stdio(debug);
  const start = options.supervise ? runtime.supervise : runtime.http;
  if (options.transport === "http" && start && !runtime.openLog)
    return start(http);

  const sink = await (runtime.openLog ?? openDebugLog)({ enabled: debug });
  let pressure: ReturnType<typeof enableRuntimePressure> | undefined;
  const log = {
    enabled: sink.enabled,
    get dropped() {
      return sink.dropped;
    },
    write: sink.write.bind(sink),
    close() {
      pressure?.close();
      return sink.close();
    },
  };
  if (debug && !log.enabled)
    process.stderr.write(
      "ast-mcp: private debug storage unavailable; logging disabled\n",
    );
  try {
    if (options.supervise) {
      const status = runtime.supervise
        ? await runtime.supervise(http)
        : await (
            await import("../server/http-supervisor")
          ).superviseHttp({ ...http, log });
      await log.close();
      return status;
    }
    if (log.enabled && !runtime.supervisedChild)
      pressure = enableRuntimePressure(undefined, undefined, undefined, log);
    if (options.transport === "http" && runtime.http) {
      const server = await runtime.http(http);
      await log.close();
      return server;
    }
    if (options.transport === "stdio") {
      const { startStdio } = await import("../index");
      await startStdio(log);
      return;
    }
    const { startHttpServer } = await import("../http");
    const server = await startHttpServer({
      host,
      port: options.port,
      debug: log,
    });
    if (runtime.supervisedChild) {
      const { attachSupervisedHttp } =
        await import("../server/http-supervisor");
      attachSupervisedHttp(server, log);
    } else {
      const endpoint = new URL("/mcp", server.url);
      process.stderr.write(`ast-mcp: listening on ${endpoint.toString()}\n`);
    }
    return server;
  } catch (error) {
    log.write({ event: "failure", phase: "startup", ...localFailure(error) });
    await log.close();
    throw error;
  }
}
