import path from "node:path";
// Test-only Bun preload. This file is not part of a package entry point.
import { isMainThread } from "node:worker_threads";

export type ProbeOptions = {
  source: string;
  instrument: boolean;
  fragments: number;
  blockDebug?: boolean;
  measureCopies?: boolean;
  retainControl?: boolean;
  inline?: boolean;
  negative?: boolean;
};
const options: ProbeOptions = JSON.parse(process.env.RELIABILITY_PROBE!);

// Optional child-only counters. Count explicit byte-buffer operations rather
// than guessing at native allocations or string copies made by the VM.
function observeCopies() {
  let bytes = 0;
  const copy = Buffer.prototype.copy;
  Buffer.prototype.copy = function (...args: Parameters<typeof copy>) {
    const count = copy.apply(this, args);
    bytes += count;
    return count;
  };
  Buffer.from = new Proxy(Buffer.from, {
    apply(target, receiver, args) {
      const result = Reflect.apply(target, receiver, args);
      if (args[0] instanceof Uint8Array) bytes += result.byteLength;
      return result;
    },
  });
  return () => bytes;
}

function tracePush() {
  const push = Array.prototype.push;
  let emitting = false;
  let reports = 0;
  Array.prototype.push = function (this: unknown[], ...items: unknown[]) {
    const before = this.length;
    const length = Reflect.apply(push, this, items);
    if (emitting || length < 65_536) return length;
    emitting = true;
    try {
      for (let boundary = 65_536; boundary <= length; boundary *= 2) {
        if (boundary <= before || reports >= 32) continue;
        reports++;
        const stack = (new Error().stack ?? "")
          .replaceAll("\\", "/")
          .split("\n")
          .slice(2)
          .flatMap(
            (line) =>
              line.match(
                /(?:src|dist|node_modules|tests)\/[\w./@-]+:\d+:\d+/u,
              )?.[0] ?? [],
          )
          .slice(0, 6);
        const item = items[0];
        process.send!({
          frame: {
            length,
            kind: item instanceof Uint8Array ? "Uint8Array" : typeof item,
            stack,
          },
        });
      }
      if (length >= 1_048_576) process.exit(86);
    } finally {
      emitting = false;
    }
    return length;
  };
}

async function emptyStream() {
  const { readSubprocessOutput } = await import(
    path.join(options.source, "src/runtime/subprocess.ts")
  );
  const empty = new Uint8Array(0);
  let pulls = 0;
  let yielded = false;
  const gate = Promise.withResolvers<void>();
  const resume = (message: unknown) => {
    if (message === "resume") gate.resolve();
  };
  process.on("message", resume);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      // Only a real event-loop turn can arm the pause. A microtask-only
      // reader reaches EOF without it and fails the progress contract.
      if (++pulls === 1)
        setImmediate(() => {
          yielded = true;
        });
      if (yielded && pulls <= options.fragments) {
        yielded = false;
        process.send!({ started: true });
        controller.enqueue(empty);
        return gate.promise;
      }
      if (pulls <= options.fragments) controller.enqueue(empty);
      else {
        controller.enqueue(new TextEncoder().encode("tail"));
        controller.close();
      }
    },
  });
  let tail: string;
  if (options.retainControl) {
    // Positive control for the tracer, not evidence about a deployed reader.
    const fragments: Uint8Array[] = [];
    for await (const chunk of stream) fragments.push(chunk);
    tail = new TextDecoder().decode(fragments.at(-1));
  } else {
    tail = await readSubprocessOutput(
      stream,
      new AbortController().signal,
      async () => {},
    );
  }
  process.off("message", resume);
  if (tail !== "tail" || pulls !== options.fragments + 1)
    throw new Error("incomplete stream");
}

async function amplifiedMiss() {
  const { patchContext } = await import("../../support/patch-context");
  const { aiderBlockStrategy, inlineAiderBlockStrategy } = await import(
    path.join(options.source, "src/patch/strategy/aiderBlock.ts")
  );
  const adapter = options.inline
    ? inlineAiderBlockStrategy
    : aiderBlockStrategy;
  try {
    await adapter.prepare({
      ...patchContext(),
      original: "  }\n".repeat(24_000),
      aiderBlocks: [
        {
          search:
            (options.negative ? "{\n" : "}\n") +
            " const value = option;\n".repeat(1000),
          replace: "done",
        },
      ],
    });
  } catch (error) {
    if ((error as { code?: string }).code === "aider_no_match") return;
    throw error;
  }
  throw new Error("unexpected Aider match");
}

async function stall() {
  const {
    superviseHttp,
  }: typeof import("../../../src/server/http-supervisor") = await import(
    path.join(options.source, "src/server/http-supervisor.ts")
  );
  let child: Bun.Subprocess;
  const status = await superviseHttp(
    {},
    {
      policy: {
        startupMs: 10_000,
        heartbeatMs: 50,
        staleMs: 1500,
        graceMs: 100,
      },
      now: () => performance.now(),
      start(_, ipc) {
        child = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            path.join(options.source, "bin/ast-mcp.ts"),
            "--ast-mcp-internal-http-child",
            "--transport",
            "http",
            "--host",
            "127.0.0.1",
            "--port",
            "0",
          ],
          {
            stdin: "ignore",
            stderr: "inherit",
            stdout: "inherit",
            ipc,
          },
        );
        return child;
      },
      log(line) {
        if (line.startsWith("ast-mcp: listening on "))
          process.kill(child.pid, "SIGSTOP");
        console.error(line);
      },
      rss: async () => undefined,
      schedule(ms, callback) {
        const timer = setTimeout(callback, ms);
        return () => clearTimeout(timer);
      },
    },
  );
  process.exit(status);
}

if (isMainThread) {
  if (options.instrument) tracePush();
  if (import.meta.main && !options.blockDebug) await stall();
  const release = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  let blocked = false;
  let cpu: NodeJS.CpuUsage | undefined;
  let copies: (() => number) | undefined;
  let transmissions = 0;
  globalThis.fetch = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      const { batch } = JSON.parse(String(init?.body));
      transmissions++;
      return Response.json({
        results: Object.fromEntries(
          batch.map(({ uuid }: { uuid: string }) => [uuid, { result: "ok" }]),
        ),
      });
    },
    { preconnect: () => {} },
  );
  process.on("message", async (message) => {
    if (message === "begin") {
      if (options.measureCopies) copies = observeCopies();
      cpu = process.cpuUsage();
    } else if (message === "finish") {
      if (!cpu) throw new Error("missing CPU baseline");
      const usage = process.cpuUsage(cpu);
      process.send!({
        done: message,
        cpuMs: (usage.user + usage.system) / 1000,
        copiedBytes: copies?.(),
        blocked,
      });
      return;
    } else if (message === "release") {
      release.resolve();
      await written.promise;
    } else if (message === "empty") await emptyStream();
    else if (message === "aider") await amplifiedMiss();
    else if (message !== "sample") return;
    process.send!({
      done: message,
      memory: process.memoryUsage(),
      transmissions,
    });
  });
  if (options.blockDebug) {
    const { runMcpCli } = await import("../../../src/cli/mcp");
    const { openDebugLog } = await import("../../../src/runtime/debug-log");
    await runMcpCli(process.argv.slice(2), {
      openLog: (settings) =>
        openDebugLog({
          ...settings,
          async write(file, bytes) {
            blocked = true;
            await release.promise;
            const { bytesWritten } = await file.write(bytes);
            blocked = false;
            if (bytesWritten > 0) written.resolve();
            return bytesWritten;
          },
        }),
    });
  }
}
