// fallow-ignore-file unused-class-member -- start and send are required Transport interface methods
// fallow-ignore-file stale-suppression -- Fallow cannot model external MCP Transport dispatch

import type { Readable, Writable } from "node:stream";

import {
  isJSONRPCRequest,
  type JSONRPCMessage,
  type JSONRPCRequest,
  parseJSONRPCMessage,
  serializeMessage,
  type Transport,
} from "@modelcontextprotocol/server";

import { cancelledRequestId } from "../helpers/mcp-schema";
import { withPressureInput, withPressureReply } from "../runtime/pressure";

const MAX_FRAME_SIZE = 10 * 1024 * 1024;
// SDK onmessage returns before tools finish. Keep admission independent of
// input reads: approvals and cancellations share the request pipe.
const MAX_IN_FLIGHT = 4;
const MAX_WAITING_BYTES = 2 * MAX_FRAME_SIZE;

interface WaitingRequest {
  message: JSONRPCRequest;
  frame: { bytes: number; waiting: number };
}

export class BatchingStdioServerTransport implements Transport {
  private frame = Buffer.alloc(0);
  private frameSize = 0;
  private discarding = false;
  private started = false;
  private closed = false;
  private writer?: Promise<void>;
  private rejectWrite?: (error: Error) => void;
  private readonly active = new Map<JSONRPCRequest["id"], JSONRPCRequest>();
  private readonly waiting = new Set<WaitingRequest>();
  private pendingErrorBytes = 0;
  private pendingProtocolErrors = 0;
  private bufferedBytes = 0;
  private paused = false;
  private checkingControls = false;
  private errorRun?: {
    code: number;
    id: string | number | null;
    count: number;
  };

  constructor(
    private readonly stdin: Readable = process.stdin,
    private readonly stdout: Writable = process.stdout,
  ) {}

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private reportError(error: unknown) {
    this.onerror?.(error instanceof Error ? error : new Error(String(error)));
  }

  private readonly onData = (chunk: Buffer | string) => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < bytes.length && !this.closed) {
      const newline = bytes.indexOf(10, offset);
      const end = newline === -1 ? bytes.length : newline;
      const length = end - offset;
      if (!this.discarding) {
        if (this.frameSize + length > MAX_FRAME_SIZE) {
          this.frame = Buffer.alloc(0);
          this.frameSize = 0;
          this.discarding = true;
          this.reportProtocolError(
            new Error(
              `Stdio input exceeded maximum frame size of ${MAX_FRAME_SIZE} bytes`,
            ),
            -32700,
            "Parse error",
          );
        } else if (length > 0) {
          const required = this.frameSize + length;
          if (required > this.frame.length) {
            const capacity = Math.min(
              MAX_FRAME_SIZE,
              Math.max(required, 1024, this.frame.length * 2),
            );
            const grown = Buffer.allocUnsafe(capacity);
            this.frame.copy(grown, 0, 0, this.frameSize);
            this.frame = grown;
          }
          bytes.copy(this.frame, this.frameSize, offset, end);
          this.frameSize = required;
        }
      }
      if (newline === -1) break;
      if (!this.discarding) {
        const line = this.frame
          .subarray(0, this.frameSize)
          .toString("utf8")
          .replace(/\r$/, "");
        const bytes = this.frameSize;
        this.frameSize = 0;
        if (line.length > 0)
          withPressureInput(bytes, () => this.processLine(line, bytes));
      }
      this.discarding = false;
      offset = newline + 1;
    }
    // Switch to bounded pulls for large backlogs, even for a giant input chunk.
    if (this.bufferedBytes >= MAX_FRAME_SIZE) this.pauseInput();
  };

  private pauseInput() {
    if (this.closed || this.paused) return;
    this.paused = true;
    this.stdin.pause();
    // All slots may await elicitation. A response must be able to arrive
    // without a terminal send or a writer drain reopening admission.
    this.stdin.on("readable", this.onReadable);
  }

  private readonly onReadable = () => this.resumeRequests();

  private readonly onError = (error: Error) => {
    this.rejectWrite?.(error);
    this.reportError(error);
    void this.close();
  };

  private readonly onEnd = () => {
    if (this.frameSize > 0 && !this.discarding)
      this.reportError(new Error("Stdio input ended during a JSON-RPC frame"));
    void this.close();
  };

  async start() {
    if (this.started) throw new Error("Stdio transport already started");
    if (this.closed) throw new Error("Stdio transport is closed");
    this.started = true;
    this.stdin.on("data", this.onData);
    this.stdin.on("error", this.onError);
    this.stdin.on("end", this.onEnd);
    this.stdin.on("close", this.onEnd);
    this.stdout.on("error", this.onError);
    this.stdout.on("close", this.onEnd);
    if (this.stdin.readableEnded || this.stdin.destroyed) this.onEnd();
  }

  private reportProtocolError(
    error: Error,
    code: number,
    message: string,
    id: string | number | null = null,
    retryable = false,
  ) {
    if (!retryable) this.reportError(error);
    const frame = {
      error: { code, message, ...(retryable && { data: { retryable } }) },
      id,
      jsonrpc: "2.0",
    } as unknown as JSONRPCMessage;
    if (!this.writer) {
      // An admission rejection may reuse an active ID. It must never
      // complete the original request through send's terminal reply path.
      const pending = retryable ? this.writeMessage(frame) : this.send(frame);
      if (retryable && this.rejectWrite) this.trackWriter(pending);
      void pending.catch((failure) => this.reportError(failure));
      return;
    }
    // A bad frame creates a reply even though it never enters the request
    // queue. Stop pulling chunks and coalesce repeated errors in this chunk.
    this.pauseInput();
    if (this.errorRun?.code === code && this.errorRun.id === id) {
      this.errorRun.count++;
      return;
    }
    // pause() cannot retract an already delivered chunk. Bound distinct
    // pending error runs, including client-controlled string IDs.
    const charge = 1024 + (typeof id === "string" ? Buffer.byteLength(id) : 0);
    if (this.pendingErrorBytes + charge > MAX_WAITING_BYTES) {
      this.onError(new Error("Stdio error reply backlog exceeded"));
      return;
    }
    this.pendingErrorBytes += charge;
    if (!retryable) this.pendingProtocolErrors++;
    const run = { code, id, count: 1 };
    this.errorRun = run;
    const pending = this.writer.then(async () => {
      while (run.count > 0) {
        run.count--;
        await this.writeMessage(frame);
      }
      this.pendingErrorBytes -= charge;
      if (!retryable) this.pendingProtocolErrors--;
      if (this.errorRun === run) this.errorRun = undefined;
    });
    this.trackWriter(pending);
    void pending.catch((failure) => this.reportError(failure));
  }

  private deserializeItem(item: unknown) {
    try {
      return parseJSONRPCMessage(item);
    } catch (error) {
      this.reportProtocolError(
        error instanceof Error ? error : new Error(String(error)),
        -32600,
        "Invalid Request",
      );
    }
  }

  private processLine(line: string, bytes: number) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      this.reportProtocolError(
        error instanceof Error ? error : new Error(String(error)),
        -32700,
        "Parse error",
      );
      return;
    }
    if (Array.isArray(parsed) && parsed.length === 0) {
      this.reportProtocolError(
        new Error("JSON-RPC batches must not be empty"),
        -32600,
        "Invalid Request",
      );
      return;
    }
    const frame = { bytes, waiting: 0 };
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      if (this.closed) return;
      const message = this.deserializeItem(item);
      if (!message) continue;
      if (
        isJSONRPCRequest(message) &&
        (this.waiting.size || !this.canDispatch(message))
      ) {
        if (!frame.waiting) {
          if (this.bufferedBytes + bytes > MAX_WAITING_BYTES) {
            this.reportProtocolError(
              new Error("Stdio request queue full"),
              -32000,
              "Server busy; retry this request",
              message.id,
              true,
            );
            continue;
          }
          this.bufferedBytes += bytes;
        }
        frame.waiting++;
        this.waiting.add({ message, frame });
        continue;
      }
      // Responses and notifications must still reach pending SDK calls.
      const id = cancelledRequestId(message);
      if (id !== undefined) {
        for (const request of this.waiting)
          if (request.message.id === id) this.releaseWaiting(request);
      }
      this.dispatch(message);
      if (id !== undefined && this.active.delete(id)) this.resumeRequests();
    }
  }

  private releaseWaiting(entry: WaitingRequest) {
    this.waiting.delete(entry);
    if (--entry.frame.waiting === 0) this.bufferedBytes -= entry.frame.bytes;
  }

  private canDispatch(message: JSONRPCRequest) {
    return (
      !this.closed &&
      !this.writer &&
      !this.checkingControls &&
      this.active.size < MAX_IN_FLIGHT &&
      !this.active.has(message.id)
    );
  }

  private dispatch(message: JSONRPCMessage) {
    if (isJSONRPCRequest(message)) this.active.set(message.id, message);
    try {
      this.onmessage?.(message);
    } catch (error) {
      this.reportError(error);
      if (isJSONRPCRequest(message))
        this.reportProtocolError(
          new Error("MCP request handler failed"),
          -32603,
          "Internal error",
          message.id,
        );
    }
  }

  private get inputBlocked() {
    // Busy replies may queue behind an elicitation. Keep pulling controls
    // until the reply backlog itself needs backpressure.
    return (
      this.closed ||
      this.pendingProtocolErrors > 0 ||
      this.pendingErrorBytes >= MAX_FRAME_SIZE
    );
  }

  private resumeRequests() {
    if (this.inputBlocked || this.checkingControls) return;
    // Read controls even when no more requests fit. Excess work receives
    // a busy reply instead of consuming the space reserved for input.
    if (this.paused) {
      this.checkingControls = true;
      try {
        while (!this.inputBlocked) {
          const length = Math.min(MAX_FRAME_SIZE, this.stdin.readableLength);
          if (!length || this.stdin.read(length) === null) break;
        }
      } finally {
        this.checkingControls = false;
      }
    }
    for (const entry of this.waiting) {
      if (!this.canDispatch(entry.message)) return;
      this.releaseWaiting(entry);
      withPressureInput(entry.frame.bytes, () => this.dispatch(entry.message));
    }
    if (!this.writer && !this.closed) {
      if (this.paused) {
        this.paused = false;
        this.stdin.off("readable", this.onReadable);
        this.stdin.resume();
      }
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.stdin.off("data", this.onData);
    this.stdin.off("readable", this.onReadable);
    this.stdin.off("error", this.onError);
    this.stdin.off("end", this.onEnd);
    this.stdin.off("close", this.onEnd);
    this.stdout.off("error", this.onError);
    this.stdout.off("close", this.onEnd);
    if (this.stdin.listenerCount("data") === 0) this.stdin.pause();
    this.frame = Buffer.alloc(0);
    this.frameSize = 0;
    this.waiting.clear();
    this.bufferedBytes = 0;
    this.active.clear();
    this.errorRun = undefined;
    this.rejectWrite?.(new Error("Stdio transport is closed"));
    this.onclose?.();
  }

  private writeMessage(message: JSONRPCMessage) {
    return withPressureReply(
      message,
      () => this.sendFrame(message),
      () => this.closed || this.stdout.destroyed,
    );
  }

  send(message: JSONRPCMessage) {
    this.errorRun = undefined;
    const write = () => this.writeMessage(message);
    // Keep the fast path synchronous. Only the blocked writer owns a drain
    // listener; later frames are not serialized until their predecessor drains.
    const pending = this.writer ? this.writer.then(write) : write();
    if (this.rejectWrite || this.writer) this.trackWriter(pending);
    // Server requests (including elicitations) share the ID space but do not
    // complete an inbound request. Ignore late completions after cancellation.
    const request =
      !("method" in message) && message.id != null
        ? this.active.get(message.id)
        : undefined;
    if (!request) return pending;
    return pending.finally(() => {
      if (this.active.get(request.id) !== request) return;
      this.active.delete(request.id);
      this.resumeRequests();
    });
  }

  private trackWriter(pending: Promise<void>) {
    this.writer = pending;
    const release = () => {
      if (this.writer !== pending) return;
      this.writer = undefined;
      this.resumeRequests();
    };
    void pending.then(release, release);
  }

  private async sendFrame(message: JSONRPCMessage) {
    if (this.closed) throw new Error("Stdio transport is closed");
    try {
      if (this.stdout.write(serializeMessage(message))) return;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.onError(failure);
      throw failure;
    }
    if (this.closed) throw new Error("Stdio transport is closed");
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        this.rejectWrite = undefined;
        this.stdout.off("drain", onDrain);
        this.stdout.off("error", onWriteError);
        this.stdout.off("close", onWriteClose);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onWriteError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onWriteClose = () =>
        onWriteError(new Error("Stdio transport is closed"));
      this.rejectWrite = onWriteError;
      this.stdout.once("drain", onDrain);
      // A standalone send can precede start and its lifetime listeners.
      if (!this.started) {
        this.stdout.once("error", onWriteError);
        this.stdout.once("close", onWriteClose);
      }
    });
  }
}
