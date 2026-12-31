import { expect, spyOn, test } from "bun:test";

import { spawnHttpMcpProcess, spawnLiveProcess } from "./support/live-process";

test("consumes large stdout records and bounds diagnostic history", async () => {
  const live = spawnLiveProcess(process.execPath, [
    "-e",
    'console.error("ready");for(let i=0;i<32;i++)console.log(i+":"+"x".repeat(65536));console.error("y".repeat(131072)+"tail")',
  ]);
  try {
    for (let i = 0; i < 32; i++)
      expect(await live.readStdoutLine()).toBe(i + ":" + "x".repeat(65536));
    expect(await live.waitForExit()).toBe(0);
    await live.waitForStderr(/ready/);
    await live.waitForStderr(/tail/);
    expect(live.diagnostics()).toContain("tail");
    expect(live.diagnostics().length).toBeLessThan(140_000);
    await expect(live.readStdoutLine()).rejects.toThrow("exited");
  } finally {
    await live.stop();
  }
});

const fastFailure =
  'import { writeSync } from "node:fs";writeSync(2,"startup failed\\n");process.exit(7)';
// Closing the listener also releases escaped fixtures without signaling a stale PID.
function descendantLifetime() {
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  return {
    script: `process.on("SIGTERM",()=>{});
      const lifetime = await Bun.connect({
        hostname:"127.0.0.1",port:${listener.port},
        socket:{data(){},close(){process.exit(0)}}
      });`,
    close: () => listener.stop(true),
  };
}

function spawnCapturedProcess(
  script: string,
  streams: Partial<Record<"stdout" | "stderr", ReadableStream<Uint8Array>>>,
  ipc?: Bun.Spawn.SpawnOptions<"pipe", "pipe", "pipe">["ipc"],
) {
  const displaced: ReadableStream<Uint8Array>[] = [];
  const originalSpawn = Bun.spawn.bind(Bun);
  const spawn = spyOn(Bun, "spawn").mockImplementationOnce(((
    command: string[],
    options: Bun.Spawn.SpawnOptions<"pipe", "pipe", "pipe">,
  ) => {
    const child = originalSpawn<"pipe", "pipe", "pipe">(command, {
      ...options,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      ...(ipc ? { ipc } : {}),
    });
    for (const name of ["stdout", "stderr"] as const) {
      const stream = streams[name];
      if (!stream) continue;
      displaced.push(child[name]);
      Object.defineProperty(child, name, { value: stream });
    }
    return child;
  }) as typeof Bun.spawn);
  try {
    return {
      live: spawnLiveProcess(process.execPath, ["-e", script]),
      closeDisplacedStreams: () =>
        Promise.all(displaced.map((stream) => stream.cancel())),
    };
  } finally {
    spawn.mockRestore();
  }
}

for (const split of [false, true]) {
  test(`active stderr readiness sees a ${split ? "split" : "single"} marker before truncation`, async () => {
    let output!: ReadableStreamDefaultController<Uint8Array>;
    const stderr = new ReadableStream<Uint8Array>({
      start(controller) {
        output = controller;
      },
    });
    const { live, closeDisplacedStreams } = spawnCapturedProcess(
      "await Bun.stdin.text()",
      { stderr },
    );
    try {
      const ready = live.waitForStderr(/ready:(\d+);/);
      const before = "a".repeat(33_000) + "rea";
      const after = "dy:42;" + "b".repeat(33_000);
      for (const chunk of split ? [before, after] : [before + after])
        output.enqueue(new TextEncoder().encode(chunk));
      output.close();
      expect((await ready)[1]).toBe("42");
      expect(live.diagnostics()).not.toContain("ready:42;");
    } finally {
      try {
        await live.stop();
      } finally {
        await closeDisplacedStreams();
      }
    }
  });
}

test("live process captures both streams and supports repeated teardown", async () => {
  const live = spawnLiveProcess(process.execPath, [
    "-e",
    'console.log("ready");console.error("fixture warning");await Bun.sleep(8_000)',
  ]);
  try {
    expect(await live.readStdoutLine()).toBe("ready");
    await live.waitForStderr(/fixture warning/);
    expect(live.diagnostics()).toContain("stdout:\nready");
    expect(live.diagnostics()).toContain("stderr:\nfixture warning");
  } finally {
    await live.stop();
    await live.stop();
  }
});

test("live process reports bounded waiting and premature exit diagnostics", async () => {
  const silent = spawnLiveProcess(process.execPath, [
    "-e",
    "await Bun.sleep(8_000)",
  ]);
  try {
    expect(silent.diagnostics()).toBe("no process output");
    await expect(silent.readStdoutLine(25)).rejects.toThrow(
      "timed out after 25ms",
    );
  } finally {
    await silent.stop();
  }
  const exited = spawnLiveProcess(process.execPath, ["-e", fastFailure]);
  try {
    expect(await exited.waitForExit()).toBe(7);
    expect(exited.diagnostics()).toContain("startup failed");
    await expect(exited.readStdoutLine()).rejects.toThrow(
      "process exited with code 7",
    );
  } finally {
    await exited.stop();
  }
});

test.skipIf(process.platform === "win32")(
  "output readiness follows inherited pipes after the leader exits",
  async () => {
    const childScript =
      'await Bun.sleep(2_500);console.error("delayed stderr");console.log("delayed stdout")';
    const script = `const child=Bun.spawn([process.execPath,"-e",${JSON.stringify(childScript)}],{stdout:"inherit",stderr:"inherit",stdin:"ignore"});child.unref();process.exit(0)`;
    const live = spawnLiveProcess(process.execPath, ["-e", script]);
    try {
      const [line, match] = await Promise.all([
        live.readStdoutLine(5_000),
        live.waitForStderr(/delayed stderr/, 5_000),
      ]);
      expect(line).toBe("delayed stdout");
      expect(match[0]).toBe("delayed stderr");
      expect(await live.waitForExit()).toBe(0);
    } finally {
      await live.stop();
    }
  },
  10_000,
);

test("readiness rejects at the relevant stream EOF while the leader remains alive", async () => {
  for (const stream of ["stdout", "stderr"] as const) {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const captured = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
    });
    const { live, closeDisplacedStreams } = spawnCapturedProcess(
      "await Bun.sleep(30_000)",
      { [stream]: captured },
    );
    try {
      const readiness =
        stream === "stdout"
          ? live.readStdoutLine(2_000)
          : live.waitForStderr(/never emitted/, 2_000);
      controller.close();
      await expect(readiness).rejects.toThrow(`${stream} closed`);
      expect(live.process.exitCode).toBeNull();
    } finally {
      try {
        await live.stop();
      } finally {
        await closeDisplacedStreams();
      }
    }
  }
});

test.skipIf(process.platform === "win32")(
  "reader failures still terminate real descendants after leader exit",
  async () => {
    const failure = new Error("injected pipe read failure");
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const streams = ["stdout", "stderr"].map(
      () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controllers.push(controller);
          },
        }),
    );
    const endpoint = Promise.withResolvers<string>();
    const lifetime = descendantLifetime();
    const childScript =
      lifetime.script +
      'const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch(){return new Response("alive")}});process.send(server.url.href)';
    const script = `const child=Bun.spawn([process.execPath,"-e",${JSON.stringify(childScript)}],{stdin:"ignore",stdout:"inherit",stderr:"inherit",ipc(message){process.send(message);child.unref();process.exit(0)}})`;
    let live: ReturnType<typeof spawnLiveProcess> | undefined;
    let captured: ReturnType<typeof spawnCapturedProcess> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      captured = spawnCapturedProcess(
        script,
        {
          stdout: streams[0],
          stderr: streams[1],
        },
        (message) => endpoint.resolve(String(message)),
      );
      live = captured.live;
      const url = await Promise.race([
        endpoint.promise,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(
            () => reject(new Error("Descendant endpoint did not become ready")),
            5_000,
          );
        }),
      ]);
      clearTimeout(deadline);
      expect(await live.process.exited).toBe(0);
      expect(
        await (await fetch(url, { signal: AbortSignal.timeout(1_000) })).text(),
      ).toBe("alive");
      for (const controller of controllers) controller.error(failure);
      await expect(live.stop()).rejects.toBe(failure);
      let stopped = false;
      const until = Date.now() + 2_000;
      while (Date.now() < until && !stopped) {
        stopped = await fetch(url, { signal: AbortSignal.timeout(250) }).then(
          () => false,
          () => true,
        );
        if (!stopped) await Bun.sleep(10);
      }
      expect(stopped).toBeTrue();
    } finally {
      clearTimeout(deadline);
      lifetime.close();
      for (const controller of controllers) controller.error(failure);
      try {
        if (live)
          await live.stop().catch((error: unknown) => {
            if (error !== failure) throw error;
          });
      } finally {
        await captured?.closeDisplacedStreams();
      }
    }
  },
  12_000,
);

test("HTTP startup failure closes the process and preserves diagnostics", async () => {
  await expect(
    spawnHttpMcpProcess(process.execPath, ["-e", fastFailure, "--"], {
      host: false,
    }),
  ).rejects.toThrow("startup failed");
});

test.skipIf(process.platform === "win32")(
  "live teardown kills descendants holding inherited pipes",
  async () => {
    const lifetime = descendantLifetime();
    const childScript = lifetime.script + 'console.error("descendant ready")';
    const script = `const child=Bun.spawn([process.execPath,"-e",${JSON.stringify(childScript)}],{stdout:"inherit",stderr:"inherit",stdin:"ignore"});child.unref();process.exit(0)`;
    let live: ReturnType<typeof spawnLiveProcess> | undefined;
    try {
      live = spawnLiveProcess(process.execPath, ["-e", script]);
      await live.waitForStderr(/descendant ready/);
      expect(await live.waitForExit()).toBe(0);
      // Inherited pipes close when this descendant stops; PID reaping belongs to the OS.
      await expect(live.stop()).resolves.toBeUndefined();
    } finally {
      lifetime.close();
      await live?.stop();
    }
  },
  10_000,
);

test.skipIf(process.platform === "win32")(
  "live teardown reports escaped descendants that keep pipes open",
  async () => {
    const lifetime = descendantLifetime();
    const childScript = lifetime.script + 'console.error("descendant ready")';
    const script = `const child=Bun.spawn([process.execPath,"-e",${JSON.stringify(childScript)}],{detached:true,stdout:"inherit",stderr:"inherit",stdin:"ignore"});child.unref();process.exit(0)`;
    let live: ReturnType<typeof spawnLiveProcess> | undefined;
    try {
      live = spawnLiveProcess(process.execPath, ["-e", script]);
      await live.waitForStderr(/descendant ready/);
      expect(await live.waitForExit()).toBe(0);
      await expect(live.stop()).rejects.toThrow(
        "Process pipes did not close after teardown",
      );
    } finally {
      lifetime.close();
      await live?.stop().catch((error: unknown) => {
        expect(error).toHaveProperty(
          "message",
          expect.stringContaining("Process pipes did not close after teardown"),
        );
      });
    }
  },
  7_000,
);
