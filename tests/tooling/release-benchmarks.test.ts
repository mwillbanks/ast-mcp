import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import platforms from "../../bin/npm-platforms.json";
import {
  qualifiedReport,
  equivalentLibraries,
} from "../../scripts/release/benchmark-reuse.ts";
import { releaseContext } from "../../scripts/release/context.ts";
import { canaryVersion } from "../../scripts/release/identity.ts";
import {
  benchmarkCommandIo,
  collectReleaseBenchmarks,
  compareMetric,
  runReleaseBenchmarks,
  releaseBenchmarksCommand,
  renderVerifiedBenchmarkReport,
  verifyReleaseBenchmarks,
  type ReleaseIdentity,
  type Runner,
} from "../../scripts/release/release-benchmarks.ts";

const release: ReleaseIdentity = { tag: "ast-mcp-v0.9.2", sha: "a".repeat(40) };
const previous: ReleaseIdentity = {
  tag: "ast-mcp-v0.9.1",
  sha: "b".repeat(40),
};
const provenance: Runner = {
  os: "linux",
  arch: "x64",
  image: "ubuntu24",
  imageVersion: "20261120.1",
  bun: "1.4.4",
  cpus: 4,
  memoryBytes: 16 * 1024 ** 3,
  runId: "123",
  runAttempt: "1",
};

function phase(attempts: number, p95Ms: number) {
  return {
    attempts,
    correct: attempts,
    p50Ms: p95Ms,
    p95Ms,
    p99Ms: p95Ms,
    failures: [],
    failureCodes: {},
    slowestFailureMs: null,
  };
}

function raw(paired = true) {
  const results = [];
  for (let round = 1; round <= 5; round++)
    for (const count of [1, 4, 16])
      for (const layout of ["same", "mixed"])
        for (const workload of ["read", "write", "indexed"])
          for (const variant of paired
            ? ["baseline", "candidate"]
            : ["baseline"])
            results.push({
              round,
              clients: count,
              layout,
              workload,
              variant,
              valid: true,
              observational: false,
              elapsedMs: count * 200,
              verifiedElapsedMs: count * 220,
              disconnectMs: 10,
              correctWorkflowsPerSecond: 10,
              latency: {
                connect: phase(count, 100),
                workflow: phase(count * 2, 100),
                firstWorkflow: phase(count, 100),
                disconnect: phase(count, 10),
                ...(workload === "read"
                  ? { map: phase(count * 2, 50) }
                  : { file_patch: phase(count * 2, 50) }),
                ...(workload === "indexed"
                  ? {
                      index: phase(
                        count + (layout === "same" ? 1 : Math.min(count, 3)),
                        10,
                      ),
                      workspace_open: phase(
                        count + (layout === "same" ? 1 : Math.min(count, 3)),
                        10,
                      ),
                      committedRetrieval: phase(count * 2, 20),
                      strictWorkingRetrieval: phase(count, 20),
                    }
                  : {}),
              },
              processMetrics: {
                peakRssKiB: 1024 * 100,
                peakProcesses: count + 1,
                brokerProcessIds: [123],
                sampledCpuSecondsLowerBound: 1,
                cleanupMs: 5,
                postDisconnectProcesses: [],
                postDisconnectRssKiB: 0,
                retainedRssKiB: 0,
                remainingProcessIds: [],
              },
            });
  return {
    base: release.sha,
    runtimes: paired
      ? { baseline: "1.4.3", candidate: provenance.bun }
      : { baseline: provenance.bun },
    bun: provenance.bun,
    platform: "linux",
    arch: "x64",
    host: { cpus: provenance.cpus, memoryBytes: provenance.memoryBytes },
    config: {
      rounds: 5,
      samples: 2,
      clients: [1, 4, 16],
      layout: ["same", "mixed"],
      workload: ["read", "write", "indexed"],
      fixturePolicy: {},
      command: ["/private/previous/ast-mcp", "mcp", "--shared-stdio"],
      ...(paired
        ? {
            compareCommand: [
              "/private/candidate/ast-mcp",
              "mcp",
              "--shared-stdio",
            ],
          }
        : {}),
    },
    results,
  };
}

function report(paired = true) {
  return collectReleaseBenchmarks(
    raw(paired),
    release,
    paired ? previous : null,
    provenance,
  );
}

describe("release benchmark thresholds", () => {
  test("broker attribution allows a prior Bun version but requires the qualified candidate runtime", () => {
    const input = raw();
    expect(
      collectReleaseBenchmarks(input, release, previous, provenance).passed,
    ).toBeTrue();
    input.runtimes.candidate = "1.4.3";
    expect(() =>
      collectReleaseBenchmarks(input, release, previous, provenance),
    ).toThrow("provenance");
    const initial = raw(false);
    initial.runtimes.baseline = "1.4.3";
    expect(() =>
      collectReleaseBenchmarks(initial, release, null, provenance),
    ).toThrow("provenance");
  });

  test("requires both strict boundaries for latency and memory", () => {
    expect(compareMetric("workflowP95Ms", 100, 125).regression).toBe(false);
    expect(compareMetric("workflowP95Ms", 100, 125.01).regression).toBe(true);
    expect(compareMetric("connectP95Ms", 200, 230).regression).toBe(false);
    expect(compareMetric("connectP95Ms", 200, 230.01).regression).toBe(true);
    expect(compareMetric("peakRssMiB", 100, 116).regression).toBe(false);
    expect(compareMetric("peakRssMiB", 100, 116.01).regression).toBe(true);
    expect(compareMetric("peakRssMiB", 200, 230).regression).toBe(false);
    expect(compareMetric("peakRssMiB", 200, 230.01).regression).toBe(true);
  });

  test("treats lower throughput as regression and supports a zero baseline", () => {
    expect(compareMetric("workflowsPerSecond", 10, 8.5).regression).toBe(false);
    expect(compareMetric("workflowsPerSecond", 10, 8.49).regression).toBe(true);
    expect(compareMetric("workflowsPerSecond", 2, 1).regression).toBe(false);
    expect(compareMetric("workflowsPerSecond", 2, 0.99).regression).toBe(true);
    expect(compareMetric("workflowsPerSecond", 10, 20).regression).toBe(false);
    expect(compareMetric("connectP95Ms", 0, 26)).toEqual({
      change: 26,
      changePercent: null,
      regression: true,
    });
    expect(compareMetric("cpuSeconds", 1, 1000).regression).toBe(false);
    expect(compareMetric("disconnectP95Ms", 1, 1000).regression).toBe(false);
  });
});

describe("release benchmark evidence", () => {
  test("canary evidence identifies its exact SHA and requires a stable baseline", () => {
    const canary = {
      sha: release.sha,
      tag: "ast-mcp-v0.0.0-canary-g" + release.sha,
    };
    const result = collectReleaseBenchmarks(
      raw(),
      canary,
      previous,
      provenance,
    );
    expect(verifyReleaseBenchmarks(result, canary).release).toEqual(canary);
    expect(() =>
      verifyReleaseBenchmarks(result, { ...canary, sha: previous.sha }),
    ).toThrow("Invalid release");
    expect(() =>
      collectReleaseBenchmarks(raw(), release, canary, provenance),
    ).toThrow("Invalid release");
  });
  test("establishes a baseline and strips command paths and process identities", () => {
    const result = report(false);
    expect(result.observations).toHaveLength(90);
    expect(result.previousRelease).toBeNull();
    expect(result.comparisons).toHaveLength(108);
    expect(result.comparisons.every((entry) => entry.previous === null)).toBe(
      true,
    );
    expect(verifyReleaseBenchmarks(result, release)).toEqual(result);
    const encoded = JSON.stringify(result);
    expect(encoded).not.toContain("/private");
    expect(encoded).not.toContain("ProcessIds");
    const markdown = renderVerifiedBenchmarkReport(
      result,
      release.tag,
      release.sha,
    );
    expect(markdown).toContain("## Benchmark comparison");
    expect(markdown).toContain("establishes the hosted benchmark baseline");
    expect(markdown.match(/xychart-beta/g)).toHaveLength(4);
    expect(markdown).toContain("| 16 | mixed | indexed |");
  });

  test("uses median rounds and regenerates comparisons during recovery", () => {
    const input = raw();
    const changed = input.results.find((cell) => cell.variant === "candidate")!;
    changed.latency.workflow = phase(2, 10000);
    const result = collectReleaseBenchmarks(
      input,
      release,
      previous,
      provenance,
    );
    expect(result.observations).toHaveLength(180);
    expect(result.passed).toBe(true);
    expect(
      result.comparisons.find((entry) => entry.metric === "workflowP95Ms")
        ?.current,
    ).toBe(100);
    expect(
      verifyReleaseBenchmarks(JSON.parse(JSON.stringify(result)), release),
    ).toEqual(result);
    expect(
      renderVerifiedBenchmarkReport(result, release.tag, release.sha),
    ).toContain("100.00 → 100.00 (+0.00%)");
  });

  test.each([
    {
      control: [204, 205, 125, 123, 126],
      candidate: [205, 132, 212, 139, 209],
      failures: 2,
    },
    {
      control: [50, 100, 200, 300, 400],
      candidate: [200, 300, 400, 50, 100],
      failures: 3,
    },
  ])(
    "gates matched rounds even when independent medians disagree: $failures failures",
    ({ control, candidate, failures }) => {
      const input = raw();
      for (const cell of input.results) {
        if (
          cell.clients !== 1 ||
          cell.workload !== "read" ||
          cell.layout !== "same"
        )
          continue;
        cell.latency.workflow = phase(
          2,
          (cell.variant === "baseline" ? control : candidate)[cell.round - 1]!,
        );
      }
      input.results.sort(
        (a, b) =>
          (a.variant === "candidate" ? -a.round : a.round) -
          (b.variant === "candidate" ? -b.round : b.round),
      );
      const report = collectReleaseBenchmarks(
        input,
        release,
        previous,
        provenance,
      );
      const latency = report.comparisons.find(
        (entry) => entry.metric === "workflowP95Ms",
      )!;
      expect(latency.regressedRounds).toBe(failures);
      expect(report.passed).toBe(failures < 3);
      if (report.passed) {
        expect(verifyReleaseBenchmarks(report, release)).toEqual(report);
        latency.regressedRounds = 0;
        expect(() => verifyReleaseBenchmarks(report, release)).toThrow(
          "comparisons",
        );
      } else {
        expect(() => verifyReleaseBenchmarks(report, release)).toThrow(
          "regression",
        );
      }
    },
  );

  test("preserves published v1 comparisons and rejects unknown versions", () => {
    const report = collectReleaseBenchmarks(
      raw(),
      release,
      previous,
      provenance,
    );
    const legacy = {
      ...report,
      schema: "ast-mcp.release-benchmarks.v1" as const,
      comparisons: report.comparisons.map(
        ({ regressedRounds, ...entry }) => entry,
      ),
    };
    // The same median passes v1 even though three matching pairs exceed both floors.
    for (const cell of legacy.observations) {
      const times =
        cell.variant === "baseline"
          ? [25, 50, 100, 150, 200]
          : [100, 150, 200, 25, 50];
      cell.workflowP95Ms = times[cell.round - 1]!;
    }
    expect(verifyReleaseBenchmarks(legacy, release)).toEqual(legacy);
    expect(() =>
      verifyReleaseBenchmarks({ ...legacy, schema: "unknown" }, release),
    ).toThrow("does not match");
  });

  test("rejects provenance, configuration, missing and duplicate cells", () => {
    const wrongHost = raw();
    wrongHost.platform = "darwin";
    expect(() =>
      collectReleaseBenchmarks(wrongHost, release, previous, provenance),
    ).toThrow("provenance");
    expect(() =>
      collectReleaseBenchmarks(raw(), release, previous, {
        ...provenance,
        image: "ubuntu22",
      }),
    ).toThrow("ubuntu-24.04");
    const wrongPolicy = raw();
    Object.assign(wrongPolicy.config.fixturePolicy, { requireHash: false });
    expect(() =>
      collectReleaseBenchmarks(wrongPolicy, release, previous, provenance),
    ).toThrow("configuration");
    const missing = raw();
    missing.results.pop();
    expect(() =>
      collectReleaseBenchmarks(missing, release, previous, provenance),
    ).toThrow("Missing benchmark cells");
    const duplicate = raw();
    duplicate.results[1] = structuredClone(duplicate.results[0]!);
    expect(() =>
      collectReleaseBenchmarks(duplicate, release, previous, provenance),
    ).toThrow("Duplicate");
  });

  test("rejects missing metrics, unsuccessful phases, invalid throughput and retained processes", () => {
    const missing = raw();
    Object.assign(missing.results[0]!.latency.workflow, { p95Ms: undefined });
    expect(() =>
      collectReleaseBenchmarks(missing, release, previous, provenance),
    ).toThrow("p95");
    const invalid = raw();
    invalid.results[0]!.valid = false;
    expect(() =>
      collectReleaseBenchmarks(invalid, release, previous, provenance),
    ).toThrow("Invalid benchmark");
    const phaseFailure = raw();
    phaseFailure.results[0]!.latency.connect.correct = 0;
    expect(() =>
      collectReleaseBenchmarks(phaseFailure, release, previous, provenance),
    ).toThrow("failed connect");
    const throughput = raw();
    throughput.results[0]!.correctWorkflowsPerSecond = 50;
    expect(() =>
      collectReleaseBenchmarks(throughput, release, previous, provenance),
    ).toThrow("Throughput");
    const retained = raw();
    retained.results[0]!.processMetrics.retainedRssKiB = 1;
    expect(() =>
      collectReleaseBenchmarks(retained, release, previous, provenance),
    ).toThrow("retained");
    const sampling = raw();
    sampling.results[0]!.processMetrics.brokerProcessIds = [];
    expect(() =>
      collectReleaseBenchmarks(sampling, release, previous, provenance),
    ).toThrow("Invalid benchmark");
  });

  test("fails closed on altered, mismatched and failed recovery reports", () => {
    const result = report();
    expect(() =>
      verifyReleaseBenchmarks(result, { ...release, sha: previous.sha }),
    ).toThrow("match");
    const altered = structuredClone(result);
    altered.comparisons[0]!.current = 1;
    expect(() => verifyReleaseBenchmarks(altered, release)).toThrow(
      "comparisons",
    );
    const unsafe = structuredClone(result);
    unsafe.observations[0]!.workflowP95Ms = Number.NaN;
    expect(() => verifyReleaseBenchmarks(unsafe, release)).toThrow(
      "workflow p95",
    );
    const failed = raw();
    for (const cell of failed.results)
      if (cell.variant === "candidate")
        cell.latency.workflow = phase(cell.clients * 2, 200);
    const failedReport = collectReleaseBenchmarks(
      failed,
      release,
      previous,
      provenance,
    );
    expect(failedReport.passed).toBe(false);
    expect(() => verifyReleaseBenchmarks(failedReport, release)).toThrow(
      "regression",
    );
    expect(() =>
      renderVerifiedBenchmarkReport(failedReport, release.tag, release.sha),
    ).toThrow("regression");
  });
});

test("collect writes regression evidence before failing and verify/render use the same report", async () => {
  const input = raw();
  for (const cell of input.results)
    if (cell.variant === "candidate")
      cell.latency.workflow = phase(cell.clients * 2, 200);
  const stored = new Map<string, unknown>([["raw.json", input]]);
  const output: string[] = [];
  const io = {
    read: async (path: string) => {
      if (!stored.has(path)) throw new Error("Missing " + path);
      return stored.get(path);
    },
    write: async (path: string, content: string) =>
      stored.set(path, JSON.parse(content)),
    output: (value: string) => {
      output.push(value);
    },
    environment: {
      ImageOS: "ubuntu24",
      ImageVersion: "20261120.1",
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "1",
    },
  };
  expect(
    await releaseBenchmarksCommand(
      [
        "collect",
        "raw.json",
        "report.json",
        release.tag,
        release.sha,
        previous.tag,
        previous.sha,
      ],
      io,
    ),
  ).toBe(1);
  expect(stored.has("report.json")).toBe(true);
  expect(output.join("")).toContain("Release benchmark gate failed");
  await expect(
    releaseBenchmarksCommand(
      ["verify", "report.json", release.tag, release.sha],
      io,
    ),
  ).rejects.toThrow("regression");
  await expect(
    releaseBenchmarksCommand(
      ["verify", "missing.json", release.tag, release.sha],
      io,
    ),
  ).rejects.toThrow("Missing");
  stored.set("report.json", report(false));
  expect(
    await releaseBenchmarksCommand(
      ["verify", "report.json", release.tag, release.sha],
      io,
    ),
  ).toBe(0);
  expect(
    await releaseBenchmarksCommand(
      ["render", "report.json", release.tag, release.sha],
      io,
    ),
  ).toBe(0);
  expect(output.join("")).toContain("~~~mermaid");
  await expect(
    releaseBenchmarksCommand(
      [
        "collect",
        "raw.json",
        "report.json",
        release.tag,
        release.sha,
        previous.tag,
      ],
      io,
    ),
  ).rejects.toThrow("Usage");
  await expect(
    releaseBenchmarksCommand(
      ["verify", "report.json", release.tag, release.sha, "extra"],
      io,
    ),
  ).rejects.toThrow("Usage");
});

test("rejects malformed evidence boundaries before report publication", () => {
  expect(() =>
    collectReleaseBenchmarks(null, release, previous, provenance),
  ).toThrow("Invalid benchmark output");
  expect(() =>
    collectReleaseBenchmarks(
      raw(),
      { ...release, tag: "v0.9.2" },
      previous,
      provenance,
    ),
  ).toThrow("Invalid release tag");
  expect(() =>
    collectReleaseBenchmarks(raw(), release, previous, {
      ...provenance,
      runId: "invalid\nidentifier",
    }),
  ).toThrow("Invalid run ID");
  expect(() =>
    collectReleaseBenchmarks(raw(), release, release, provenance),
  ).toThrow("Previous release must differ");
  const cases: Array<[string, (input: ReturnType<typeof raw>) => void]> = [
    [
      "Missing benchmark results",
      (input) => {
        Object.assign(input, { results: null });
      },
    ],
    [
      "Unordered workflow",
      (input) => {
        input.results[0]!.latency.workflow.p50Ms = 101;
      },
    ],
    [
      "Invalid observation cell",
      (input) => {
        input.results[0]!.round = 6;
      },
    ],
    [
      "Invalid phase attempt count",
      (input) => {
        Object.assign(input.results[0]!.latency, {
          customPhase: phase(1.5, 10),
        });
      },
    ],
  ];
  for (const [message, mutate] of cases) {
    const input = raw();
    mutate(input);
    expect(() =>
      collectReleaseBenchmarks(input, release, previous, provenance),
    ).toThrow(message);
  }
  const initial = raw(false);
  initial.results[0]!.variant = "candidate";
  expect(() =>
    collectReleaseBenchmarks(initial, release, null, provenance),
  ).toThrow("Unexpected initial benchmark variant");
});

test("rejects malformed persisted reports and renders improvements and zero values", () => {
  const sameRelease = report();
  sameRelease.previousRelease = release;
  expect(() => verifyReleaseBenchmarks(sameRelease, release)).toThrow(
    "Invalid previous release",
  );
  const wrongSettings = report();
  wrongSettings.settings = { ...wrongSettings.settings, rounds: 4 };
  expect(() => verifyReleaseBenchmarks(wrongSettings, release)).toThrow(
    "Unexpected benchmark report settings",
  );
  const missingObservations = report();
  Object.assign(missingObservations, { observations: null });
  expect(() => verifyReleaseBenchmarks(missingObservations, release)).toThrow(
    "Missing report observations",
  );
  const wrongVariant = report(false);
  wrongVariant.observations[0]!.variant = "baseline";
  expect(() => verifyReleaseBenchmarks(wrongVariant, release)).toThrow(
    "Unexpected benchmark variant",
  );
  const input = raw();
  for (const cell of input.results) {
    cell.latency.connect = phase(cell.clients, 0);
    if (cell.variant === "candidate")
      cell.latency.workflow = phase(cell.clients * 2, 90);
  }
  const improved = collectReleaseBenchmarks(
    input,
    release,
    previous,
    provenance,
  );
  const markdown = renderVerifiedBenchmarkReport(
    improved,
    release.tag,
    release.sha,
  );
  expect(markdown).toContain("0.00 → 0.00 (n/a)");
  expect(markdown).toContain("100.00 → 90.00 (-10.00%)");
});

test("collect establishes the initial baseline with complete hosted provenance", async () => {
  const input = raw(false);
  let saved: unknown;
  let output = "";
  const io = {
    read: async () => input,
    write: async (_path: string, content: string) => {
      saved = JSON.parse(content);
    },
    output: (content: string) => {
      output += content;
    },
    environment: {
      ImageOS: "ubuntu24",
      ImageVersion: "20261120.1",
      GITHUB_RUN_ID: "987",
      GITHUB_RUN_ATTEMPT: "2",
    },
  };
  expect(
    await releaseBenchmarksCommand(
      ["collect", "raw.json", "report.json", release.tag, release.sha],
      io,
    ),
  ).toBe(0);
  expect(output).toContain("Release benchmark gate passed");
  expect(verifyReleaseBenchmarks(saved, release).runner).toMatchObject({
    runId: "987",
    runAttempt: "2",
  });
  await expect(releaseBenchmarksCommand([], io)).rejects.toThrow(
    "Invalid benchmark command arguments",
  );
  await expect(
    releaseBenchmarksCommand(
      ["verify", "report.json", release.tag, release.sha, "1", "2", "3", "4"],
      io,
    ),
  ).rejects.toThrow("Invalid benchmark command arguments");
  await expect(
    releaseBenchmarksCommand(
      ["collect", "raw.json", "report.json", release.tag, release.sha],
      { ...io, environment: {} },
    ),
  ).rejects.toThrow("ubuntu-24.04");
});

test("CLI adapters bound JSON input, persist evidence and report command failures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ast-release-benchmark-cli-"));
  const file = join(directory, "report.json");
  const oversized = join(directory, "oversized.json");
  const stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await benchmarkCommandIo.write(file, JSON.stringify(report(false)));
    expect(await benchmarkCommandIo.read(file)).toEqual(report(false));
    benchmarkCommandIo.output("adapter output\n");
    expect(stdout).toHaveBeenCalledWith("adapter output\n");
    await benchmarkCommandIo.write(oversized, " ".repeat(8 * 1024 * 1024 + 1));
    await expect(benchmarkCommandIo.read(oversized)).rejects.toThrow(
      "exceeds 8 MiB",
    );
    const errors: string[] = [];
    expect(
      await runReleaseBenchmarks(
        ["verify", file, release.tag, release.sha],
        benchmarkCommandIo,
        (message) => {
          errors.push(message);
        },
      ),
    ).toBe(0);
    expect(errors).toEqual([]);
    expect(
      await runReleaseBenchmarks([], benchmarkCommandIo, (message) => {
        errors.push(message);
      }),
    ).toBe(1);
    expect(errors).toContain("Invalid benchmark command arguments");
    const rejectedRead = {
      ...benchmarkCommandIo,
      read: () => Promise.reject("read refused"),
    };
    expect(
      await runReleaseBenchmarks(
        ["verify", file, release.tag, release.sha],
        rejectedRead,
        (message) => {
          errors.push(message);
        },
      ),
    ).toBe(1);
    expect(errors).toContain("read refused");
  } finally {
    stdout.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

test("preserves decimal threshold equality and rejects measurable excess", () => {
  expect(compareMetric("workflowsPerSecond", 10.4, 8.84).regression).toBe(
    false,
  );
  expect(compareMetric("workflowsPerSecond", 10.4, 8.83999999).regression).toBe(
    true,
  );
  expect(compareMetric("workflowP95Ms", 200.2, 230.23).regression).toBe(false);
  expect(compareMetric("workflowP95Ms", 200.2, 230.23000001).regression).toBe(
    true,
  );
  expect(compareMetric("connectP95Ms", 0.1, 25.1).regression).toBe(false);
  expect(compareMetric("connectP95Ms", 0.1, 25.10000001).regression).toBe(true);
  expect(compareMetric("peakRssMiB", 0.1, 16.1).regression).toBe(false);
  expect(compareMetric("peakRssMiB", 0.1, 16.10000001).regression).toBe(true);
  expect(compareMetric("workflowsPerSecond", 2.4, 1.4).regression).toBe(false);
  expect(compareMetric("workflowsPerSecond", 2.4, 1.39999999).regression).toBe(
    true,
  );
});

test("permits transient post-disconnect snapshots after successful final cleanup", () => {
  const input = raw();
  Object.assign(input.results[0]!.processMetrics, {
    postDisconnectProcesses: [
      { pid: 123, parent: 456, rssKiB: 128, role: "broker" },
    ],
    postDisconnectRssKiB: 128,
  });
  const result = collectReleaseBenchmarks(input, release, previous, provenance);
  expect(result.passed).toBe(true);
  expect(JSON.stringify(result)).not.toContain("postDisconnect");
  const inconsistent = structuredClone(input);
  inconsistent.results[0]!.processMetrics.postDisconnectRssKiB = 0;
  expect(() =>
    collectReleaseBenchmarks(inconsistent, release, previous, provenance),
  ).toThrow("Post-disconnect RSS");
  const invalidRole = structuredClone(input);
  Object.assign(invalidRole.results[0]!.processMetrics, {
    postDisconnectProcesses: [
      { pid: 123, parent: 456, rssKiB: 128, role: "unknown" },
    ],
  });
  expect(() =>
    collectReleaseBenchmarks(invalidRole, release, previous, provenance),
  ).toThrow("process role");
  const retained = structuredClone(input);
  Object.assign(retained.results[0]!.processMetrics, {
    remainingProcessIds: [123],
  });
  expect(() =>
    collectReleaseBenchmarks(retained, release, previous, provenance),
  ).toThrow("retained processes");
});

test("requires every emitted setup and workload phase with exact attempt counts", () => {
  for (const count of [1, 4, 16])
    for (const layout of ["same", "mixed"]) {
      const input = raw();
      const cell = input.results.find(
        (entry) =>
          entry.clients === count &&
          entry.layout === layout &&
          entry.workload === "indexed",
      )!;
      const activeCheckouts = layout === "same" ? 1 : Math.min(count, 3);
      expect(cell.latency.index?.attempts).toBe(count + activeCheckouts);
      expect(cell.latency.workspace_open?.attempts).toBe(
        count + activeCheckouts,
      );
      for (const name of [
        "index",
        "workspace_open",
        "committedRetrieval",
        "strictWorkingRetrieval",
        "firstWorkflow",
      ]) {
        const missing = structuredClone(input);
        const target = missing.results.find(
          (entry) =>
            entry.clients === count &&
            entry.layout === layout &&
            entry.workload === "indexed",
        )!;
        const phases = target.latency as Record<string, unknown>;
        delete phases[name];
        expect(() =>
          collectReleaseBenchmarks(missing, release, previous, provenance),
        ).toThrow();
      }
      const wrongCount = structuredClone(input);
      const target = wrongCount.results.find(
        (entry) =>
          entry.clients === count &&
          entry.layout === layout &&
          entry.workload === "indexed",
      )!;
      target.latency.index = phase(count + activeCheckouts + 1, 10);
      expect(() =>
        collectReleaseBenchmarks(wrongCount, release, previous, provenance),
      ).toThrow("failed index");
      target.latency.index = phase(count + activeCheckouts, 10);
      target.latency.workspace_open = phase(count + activeCheckouts + 1, 10);
      expect(() =>
        collectReleaseBenchmarks(wrongCount, release, previous, provenance),
      ).toThrow("failed workspace open");
    }
  const missingFailureField = raw();
  Object.assign(missingFailureField.results[0]!.latency.connect, {
    slowestFailureMs: undefined,
  });
  expect(() =>
    collectReleaseBenchmarks(
      missingFailureField,
      release,
      previous,
      provenance,
    ),
  ).toThrow("failed connect");
});

test("verifies comparison field values independently of JSON property order", () => {
  const original = report();
  const reordered = structuredClone(original);
  Object.assign(reordered, {
    comparisons: reordered.comparisons.map((entry) =>
      Object.fromEntries(Object.entries(entry).reverse()),
    ),
  });
  expect(
    verifyReleaseBenchmarks(JSON.parse(JSON.stringify(reordered)), release),
  ).toEqual(original);
  const missing = structuredClone(reordered);
  Object.assign(missing, {
    comparisons: missing.comparisons.map(({ change, ...entry }) => entry),
  });
  expect(() => verifyReleaseBenchmarks(missing, release)).toThrow(
    "comparisons",
  );
  const extra = structuredClone(reordered);
  Object.assign(extra.comparisons[0]!, { unexpected: true });
  expect(() => verifyReleaseBenchmarks(extra, release)).toThrow("comparisons");
  const altered = structuredClone(reordered);
  altered.comparisons[0]!.regression = true;
  expect(() => verifyReleaseBenchmarks(altered, release)).toThrow(
    "comparisons",
  );
});

test("requires hosted runner metadata without placeholder fallbacks", () => {
  for (const imageVersion of ["unknown", "local", "placeholder", "n/a", "   "])
    expect(() =>
      collectReleaseBenchmarks(raw(), release, previous, {
        ...provenance,
        imageVersion,
      }),
    ).toThrow();
  for (const field of ["runId", "runAttempt"] as const)
    for (const value of ["local", "unknown", "0", "-1", "1.5", ""])
      expect(() =>
        collectReleaseBenchmarks(raw(), release, previous, {
          ...provenance,
          [field]: value,
        }),
      ).toThrow();
  expect(
    collectReleaseBenchmarks(raw(), release, previous, {
      ...provenance,
      imageVersion: "ubuntu-image-build-42",
    }).passed,
  ).toBe(true);
  const persisted = report();
  persisted.runner.runId = "local";
  expect(() => verifyReleaseBenchmarks(persisted, release)).toThrow(
    "hosted image version and run metadata",
  );
});

test("reuse revalidates the original report, runtime and baseline without losing provenance", () => {
  const original = report();
  original.runner.bun = Bun.version;
  const target = { tag: "ast-mcp-v0.9.3", sha: "c".repeat(40) };
  function reuse(value: unknown, baseline = previous, digest?: string) {
    const bytes = Buffer.from(JSON.stringify(value));
    return qualifiedReport(
      bytes,
      digest ?? new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
      release,
      baseline,
      target,
    );
  }
  const result = reuse(original)!;
  expect(result.measuredRelease).toEqual(release);
  expect(verifyReleaseBenchmarks(result, target).observations).toEqual(
    original.observations,
  );
  expect(reuse(original, { ...previous, sha: target.sha })).toBeUndefined();
  expect(
    reuse({ ...original, runner: { ...original.runner, bun: "0.0.0" } }),
  ).toBeUndefined();
  expect(() => reuse(original, previous, "bad")).toThrow("digest");
  expect(() => reuse({ ...original, passed: false })).toThrow("regression");
  expect(() => reuse({ ...original, release: target })).toThrow(
    "does not match",
  );
});

test("reuse requires identical packed workers, dependencies and library code except build identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "benchmark-archives-"));
  try {
    const source = releaseContext(
      "canary",
      release.sha,
      release.sha,
      canaryVersion(release.sha),
    );
    const target = releaseContext(
      "stable",
      previous.sha,
      previous.sha,
      "0.9.3",
    );
    async function pack(
      context: typeof source,
      worker = "original",
      dependency = "1",
      code = "same",
    ) {
      const file = join(root, context.sourceSha + ".tgz");
      const archive = new Bun.Archive(
        {
          "package/package.json": JSON.stringify({
            name: "@mwillbanks/ast-mcp",
            version: context.version,
            dependencies: { lib: dependency },
            optionalDependencies: Object.fromEntries(
              Object.keys(platforms).map((p) => [
                "@mwillbanks/ast-mcp-" + p,
                context.version,
              ]),
            ),
          }),
          "package/dist/ast-mcp.js":
            JSON.stringify([context.version, context.sourceSha, code]) +
            "\n//# debugId=" +
            context.sourceSha.slice(0, 32).toUpperCase(),
          "package/dist/workers/index.js": worker,
        },
        { compress: "gzip" },
      );
      await Bun.write(file, await archive.bytes());
      return file;
    }
    const file = await pack(source);
    const integrity =
      "sha512-" +
      new Bun.CryptoHasher("sha512")
        .update(await Bun.file(file).bytes())
        .digest("base64");
    const compare = async (worker?: string, dep?: string, code?: string) =>
      equivalentLibraries(
        file,
        integrity,
        source,
        await pack(target, worker, dep, code),
        target,
      );
    expect(await compare()).toBe(true);
    expect(await compare("changed")).toBe(false);
    expect(await compare(undefined, "2")).toBe(false);
    expect(await compare(undefined, undefined, "changed")).toBe(false);
    const linked = join(root, "linked.tgz");
    await mkdir(join(root, "package/dist"), { recursive: true });
    await Bun.write(join(root, "package/package.json"), "{}");
    await symlink("../package.json", join(root, "package/dist/link"));
    await Bun.$`tar -czf ${linked} -C ${root} package`;
    await expect(
      equivalentLibraries(file, integrity, source, linked, target),
    ).rejects.toThrow("member type");
    await expect(
      equivalentLibraries(file, "bad", source, file, target),
    ).rejects.toThrow("integrity");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
