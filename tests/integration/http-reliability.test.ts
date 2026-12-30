import { expect, spyOn, test } from "bun:test";
import path from "node:path";

import {
  assertWorkspace,
  type Measurements,
  runReliabilityScenario as runScenario,
  type Scenario,
  sourceRoot,
  summaries,
  timed,
} from "../../scripts/benchmark/shared-runtime";
import {
  measureCell,
  variant,
} from "../../scripts/benchmark/shared-runtime-baseline";
import { guardLiveProcess, spawnLiveProcess } from "./support/live-process";

// Reserve the rest of the runner's 30 s for inventory and process teardown.
const limits = { timeoutMs: 8_000 };
const runReliabilityScenario = (input: Scenario) => runScenario(input, limits);

test("keeps dirty anchor proof separate from release retrieval counts", async () => {
  const result = await measureCell(
    [process.execPath, path.join(sourceRoot, "bin/ast-mcp.ts"), "mcp"],
    1,
    "same",
    "indexed",
    1,
    2000,
    {},
    Bun.version,
  );
  expect(result.error).toBeUndefined();
  expect(result.valid).toBeTrue();
  expect(result.latency.strictWorkingRetrieval?.attempts).toBe(1);
  expect(result.latency.committedRetrieval?.correct).toBe(1);
  expect(result.latency.workingAnchor?.correct).toBe(1);
}, 30_000);

test("never attributes the runner version to an unknown command", () => {
  expect(variant("runner", [process.execPath, "mcp"]).runtimeVersion).toBe(
    Bun.version,
  );
  expect(variant("external", ["/missing-runtime", "mcp"]).runtimeVersion).toBe(
    "unknown",
  );
});

test("rejects checkout and revision substitutions even with a valid workspace ID", () => {
  const revision = { kind: "commit", oid: "selected" } as const;
  const workspace = {
    checkoutRoot: "/linked",
    workspaceId: "bound",
    selectedRevision: {
      selector: revision,
      resolvedCommitOid: revision.oid,
      readOnly: true,
    },
  };
  expect(assertWorkspace(workspace, "/linked", revision)).toBe("bound");
  expect(() => assertWorkspace(workspace, "/main", revision)).toThrow();
  expect(() => assertWorkspace(workspace, "/linked")).toThrow();
  expect(() =>
    assertWorkspace(workspace, "/linked", { ...revision, oid: "other" }),
  ).toThrow();
});

for (const transport of ["legacy", "modern", "stdio"] as const) {
  test(`verifies every supported mixed ${transport} item`, async () => {
    const normal = await runReliabilityScenario({
      transport,
      mode: "mixed",
      rounds: 2,
      overlapWrites: transport !== "stdio",
      instrument: true,
      measureCopies: true,
    });
    expect(normal.completed).toBe(transport === "stdio" ? 44 : 56);
    expect(normal.cpuMs).toBeNumber();
    expect(normal.firstResultP50Ms).toBeNumber();
    expect(normal.peakPendingCalls).toBe(transport === "stdio" ? 1 : 5);
    expect(normal.copiedBytes).toBeGreaterThan(0);
    expect(normal.failed).toBe(0);
    expect(normal.unverifiedWrites).toBe(0);
    expect(normal.exits).toBe(0);
    expect(normal.orphanPids).toEqual([]);
    expect(normal.frames).toEqual([]);
    expect(normal.peakRssBytes).toBeGreaterThan(0);
  });
}

const input = { transport: "legacy", rounds: 1, instrument: true } as const;
test("rejects incompatible evidence labels before launching the target", async () => {
  for (const options of [
    { mode: "empty", bundle: true },
    { mode: "aider", bundle: true },
    { mode: "stalled", bundle: true },
    { mode: "stalled", rounds: 2 },
    { mode: "stalled", transport: "stdio" },
    { mode: "slow-reader", transport: "stdio" },
    { mode: "mixed", transport: "stdio", cancel: true },
    { mode: "mixed", transport: "stdio", overlapWrites: true },
    { mode: "git", overlapWrites: true },
    { mode: "git", fastDrain: true },
    { mode: "stalled", count: 2 },
    { mode: "stalled", size: 1 },
    { mode: "mixed", transport: "modern", reconnect: true, rounds: 2 },
    { mode: "mixed", transport: "stdio", reconnect: true, rounds: 2 },
    { mode: "mixed", reconnect: true },
  ] as const)
    await expect(
      runReliabilityScenario({ ...input, ...options, source: "/missing" }),
    ).rejects.toThrow("Unsupported");
});

test("checks committed bytes independently of a dirty linked checkout", async () => {
  const result = await runReliabilityScenario({
    ...input,
    mode: "git",
    linked: true,
    reconnect: true,
    rounds: 2,
  });
  expect(result.completed).toBe(22);
  expect(result.progress).toBeUndefined();
});
test("detects injected retention", async () => {
  const baselineProbe = await runReliabilityScenario({
    ...input,
    mode: "empty",
    retainControl: true,
    rounds: 2,
  });
  expect(baselineProbe.frames).toContainEqual(
    expect.objectContaining({ length: 65_536, kind: "Uint8Array" }),
  );
  expect(baselineProbe.frames[0]?.stack.join(" ")).toContain("array-probe.ts:");
  expect(baselineProbe.progress).toBeFalse();
  expect(baselineProbe.progressFailures).toBe(2);
});

test("verifies a yielding reader with trailing data", async () => {
  const fixedStream = await runReliabilityScenario({ ...input, mode: "empty" });
  expect(fixedStream.frames).toEqual([]);
  expect(fixedStream.progress).toBeTrue();
  expect(fixedStream.exits).toBe(0);
  expect(fixedStream.orphanPids).toEqual([]);
});

test.skipIf(process.platform === "win32")(
  "retires the deliberately suspended serving child and reaps its group",
  async () => {
    const stalled = await runReliabilityScenario({ ...input, mode: "stalled" });
    expect(stalled.exits).toBe(1);
    expect(stalled.orphanPids).toEqual([]);
  },
);

for (const mode of [
  "aider",
  "long-line",
  "git",
  "unified",
  "slow-reader",
  "refresh",
] as const) {
  test(`qualifies isolated ${mode} work`, async () => {
    const result = await runReliabilityScenario({ ...input, mode });
    expect(result.completed).toBeGreaterThan(0);
    expect(result.failed).toBe(0);
    expect(result.unverifiedWrites).toBe(0);
    expect(result.exits).toBe(0);
    expect(result.orphanPids).toEqual([]);
  });
}

test("rebinds a legacy session and accepts reads after client cancellation", async () => {
  const result = await runReliabilityScenario({
    ...input,
    mode: "mixed",
    reconnect: true,
    debug: "normal",
    cancel: true,
    linked: true,
    rounds: 2,
  });
  expect(result.completed).toBe(44);
  expect(result.failed).toBe(0);
});

test("delivers SDK batches only to the stub despite a blocked debug sink", async () => {
  const result = await runReliabilityScenario({
    ...input,
    mode: "mixed",
    debug: "blocked",
    sdk: true,
    rounds: 6,
  });
  expect(result.blockedDebug).toBeTrue();
  expect(result.transmissions).toBeGreaterThan(0);
  expect(result.completed).toBe(132);
});

test("failed exercise never adopts or signals an exited leader's reused PID", async () => {
  const live = spawnLiveProcess(process.execPath, ["-e", "process.exit(0)"]);
  expect(await live.waitForExit()).toBe(0);
  const { pid } = live.process;
  const signals: number[] = [];
  const kill = spyOn(process, "kill").mockImplementation((target) => {
    signals.push(target);
    return true;
  });
  const scan = spyOn(Bun, "spawn").mockImplementation((() => ({
    exited: Promise.resolve(0),
    stdout: {
      text: async () =>
        signals.includes(pid)
          ? "0 1 1 1 init"
          : `1 ${pid} ${pid} 1 replacement\n${pid} ${pid} ${pid + 1} 1 child`,
    },
  })) as unknown as typeof Bun.spawn);
  try {
    await expect(
      guardLiveProcess(
        live,
        async () => {
          throw new Error("controlled failure");
        },
        limits,
      ),
    ).rejects.toThrow("controlled failure");
    expect(scan).toHaveBeenCalled();
    expect(signals).toEqual([]);
  } finally {
    scan.mockRestore();
    kill.mockRestore();
    await live.stop();
  }
});

for (const fail of [false, true]) {
  test.skipIf(process.platform === "win32")(
    `detects and reaps detached descendants after ${fail ? "failure" : "success"}`,
    async () => {
      const live = spawnLiveProcess(process.execPath, [
        "--no-env-file",
        "-e",
        `
        const child=Bun.spawn([process.execPath,"--no-env-file","-e","await Bun.sleep(15000)"],{detached:true, stdin:"ignore",stdout:"inherit",stderr:"ignore"});
        console.log(child.pid);
        await child.exited;
      `,
      ]);
      let detached = 0;
      const run = guardLiveProcess(
        live,
        async () => {
          detached = Number(await live.readStdoutLine());
          if (fail) throw new Error("controlled failure");
          return {};
        },
        limits,
      );
      await expect(run).rejects.toThrow(
        fail ? "controlled failure" : "retained descendants",
      );
      expect(detached).toBeGreaterThan(1);
      expect(() => process.kill(detached, 0)).toThrow(
        expect.objectContaining({ code: "ESRCH" }),
      );
    },
  );
}

test("keeps rejected benchmark observations distinct from completed rounds", async () => {
  const measurements: Measurements = new Map();
  const failure = Object.assign(new Error("controlled"), {
    code: "fixture_failure",
  });
  await expect(
    timed(measurements, "round", async () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  await timed(measurements, "round", async () => true);
  expect(summaries(measurements).round).toMatchObject({
    attempts: 2,
    correct: 1,
    failureCodes: { fixture_failure: 1 },
    failures: ["controlled"],
  });
  await expect(
    runReliabilityScenario({ ...input, mode: "mixed", rounds: 0 }),
  ).rejects.toThrow("Expected an integer");
});

test("an expired scenario budget stops the leader before exercise", async () => {
  const live = spawnLiveProcess(process.execPath, [
    "-e",
    "await Bun.stdin.text()",
  ]);
  await expect(
    guardLiveProcess(
      live,
      async () => {
        throw new Error("exercise started");
      },
      { timeoutMs: 0 },
    ),
  ).rejects.toThrow("scenario limit");
  expect(await live.process.exited).not.toBe(0);
});

test("scenario timeout interrupts a pending exit and reaps the leader", async () => {
  const live = spawnLiveProcess(process.execPath, [
    "-e",
    "await Bun.stdin.text()",
  ]);
  await expect(
    guardLiveProcess(live, () => live.waitForExit(), { timeoutMs: 1 }),
  ).rejects.toThrow("scenario limit");
  expect(await live.process.exited).not.toBe(0);
});

test("enforces the external RSS ceiling and reaps the live leader", async () => {
  const live = spawnLiveProcess(process.execPath, [
    "--no-env-file",
    "-e",
    'console.log("ready"); await Bun.stdin.text();',
  ]);
  try {
    expect(await live.readStdoutLine()).toBe("ready");
    const pending = Promise.withResolvers<never>();
    await expect(
      guardLiveProcess(live, () => pending.promise, {
        ...limits,
        maxRssBytes: 1,
      }),
    ).rejects.toThrow("RSS limit");
    expect(await live.process.exited).not.toBe(0);
  } finally {
    await live.stop();
  }
});
