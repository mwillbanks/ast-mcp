import {
  isJSONRPCResultResponse,
  specTypeSchemas,
} from "@modelcontextprotocol/server";

import { collectBytes } from "../runtime/bounded-bytes";

export const HTTP_STARTUP_MS = 5000;
const retryMs = 100;
const protocolVersion = "2025-06-18";
const initialize = JSON.stringify({
  id: 1,
  jsonrpc: "2.0",
  method: "initialize",
  params: {
    capabilities: {},
    clientInfo: { name: "ast-mcp-readiness", version: "1" },
    protocolVersion,
  },
});

async function initialized(response: Response, signal: AbortSignal) {
  const format = response.headers.get("content-type")?.split(";")[0]?.trim();
  if (
    response.status !== 200 ||
    !response.body ||
    (format !== "application/json" && format !== "text/event-stream")
  ) {
    void response.body?.cancel().catch(() => {});
    return false;
  }
  const bytes = await collectBytes(response.body, {
    limit: 1024 * 1024,
    signal,
    overflow: () => new Error("Oversized initialize response"),
  });
  const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  // The stateful SDK closes this finite response after the initialize result.
  const payload =
    format === "application/json"
      ? body
      : body
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5))
          .join("\n");
  const message: unknown = JSON.parse(payload);
  if (
    !isJSONRPCResultResponse(message) ||
    message.id !== 1 ||
    "error" in message
  )
    return false;
  const parsed = specTypeSchemas.InitializeResult["~standard"].validate(
    message.result,
  );
  return !parsed.issues && parsed.value.protocolVersion === protocolVersion;
}

async function probe(
  url: string,
  signal: AbortSignal,
  deadline: AbortSignal,
  end: number,
) {
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal,
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: initialize,
  });
  const session = response.headers.get("mcp-session-id");
  if (!session) return initialized(response, signal);
  // Reserve at most one retry interval for DELETE. Caller cancellation stops
  // body consumption, but cleanup still has the original hard deadline.
  const remaining = Math.max(0, end - performance.now());
  const body = new AbortController();
  const timer = setTimeout(
    () => body.abort(),
    remaining - Math.min(retryMs, remaining / 2),
  );
  const ready = await initialized(
    response,
    AbortSignal.any([signal, body.signal]),
  )
    .catch(() => false)
    .finally(() => clearTimeout(timer));
  const closed = await fetch(url, {
    method: "DELETE",
    redirect: "error",
    signal: deadline,
    headers: {
      "mcp-session-id": session,
      "mcp-protocol-version": protocolVersion,
    },
  });
  void closed.body?.cancel().catch(() => {});
  return ready && closed.ok;
}

function retry(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const resume = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", resume);
      resolve();
    };
    const timer = setTimeout(resume, retryMs);
    signal.addEventListener("abort", resume, { once: true });
  });
}

export async function waitForService(
  url: string,
  timeoutMs = HTTP_STARTUP_MS,
  external?: AbortSignal,
) {
  const deadline = new AbortController();
  const signal = external
    ? AbortSignal.any([external, deadline.signal])
    : deadline.signal;
  const failure = new Error(
    `Managed ast-mcp service did not become ready at ${url}`,
  );
  const end = performance.now() + timeoutMs;
  const timer = setTimeout(() => deadline.abort(failure), timeoutMs);
  try {
    while (!signal.aborted && performance.now() < end) {
      const ready = await probe(url, signal, deadline.signal, end).catch(
        () => false,
      );
      if (signal.aborted || performance.now() >= end) break;
      if (ready) return;
      await retry(signal);
    }
    external?.throwIfAborted();
    throw failure;
  } finally {
    clearTimeout(timer);
  }
}
