import type { DebugLog } from "../runtime/debug-log";
import {
  installProcessFailureHandlers,
  installProcessSignalHandlers,
} from "../runtime/signals";
import { createServer } from "./index";

export {
  createServer,
  installProcessFailureHandlers,
  installProcessSignalHandlers,
};

export function createProcessServer(debug?: DebugLog) {
  const server = createServer({}, { debug }, {}, { transport: "stdio" });
  const close = server.close.bind(server);
  let closing: Promise<void> | undefined;
  server.close = () => {
    closing ??= Promise.resolve().then(async () => {
      const deadline = setTimeout(() => {
        process.stderr.write("ast-mcp connection shutdown timed out\n");
        process.exit(1);
      }, 5000);
      try {
        await close();
      } finally {
        await debug?.close();
        clearTimeout(deadline);
        disposeSignals?.();
        disposeFailures?.();
      }
    });
    return closing;
  };
  const disposeSignals = installProcessSignalHandlers(
    server.close.bind(server),
  );
  const disposeFailures = installProcessFailureHandlers(
    server.close.bind(server),
    process,
    5000,
    (error) => server.telemetry.reportException(error, true),
  );
  return server;
}
