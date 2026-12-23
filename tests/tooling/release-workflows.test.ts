import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { $ } from "bun";

import { discoverTestFiles } from "../../scripts/testing/test-shard.ts";
type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  "continue-on-error"?: boolean;
};
type Job = {
  if?: string;
  uses?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  secrets?: Record<string, string>;
  with?: Record<string, string>;
  outputs?: Record<string, string>;
  steps?: Step[];
  strategy?: {
    "fail-fast"?: boolean;
    matrix?:
      | string
      | {
          os?: string[];
          installer?: string[];
          include?: { os: string; target: string }[];
          platform?: {
            os: string;
            platform: string;
            arch: string;
          }[];
        };
  };
};
type Workflow = {
  on: Record<string, unknown>;
  concurrency?: Record<string, string>;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
};
async function workflow(name: string): Promise<Workflow> {
  return Bun.YAML.parse(
    await Bun.file(
      new URL(`../../.github/workflows/${name}.yml`, import.meta.url),
    ).text(),
  ) as Workflow;
}
const ci = await workflow("ci");
const release = await workflow("release");
const consumers = await workflow("package-consumers");
const standalone = await workflow("standalone");
function job(source: Workflow, name: string): Job {
  const result = source.jobs[name];
  if (!result) throw new Error(`Missing job ${name}`);
  return result;
}
describe("standalone release contracts", () => {
  test("builds each target natively and qualifies the exact shared archive", () => {
    const targets = [
      "darwin-arm64",
      "linux-arm64",
      "linux-arm64-musl",
      "linux-x64",
      "linux-x64-musl",
      "windows-x64",
    ];
    expect(Object.keys(standalone.on)).toEqual(["workflow_call"]);
    expect(ci.on.merge_group).toEqual({ types: ["checks_requested"] });
    const build = job(standalone, "build");
    const native = job(standalone, "compile");
    expect(build.needs).toBe("compile");
    const compile = native.steps?.find((step) =>
      step.name?.startsWith("Compile trimmed AOT executable"),
    )?.run;
    expect(compile).toContain('--target "$target"');
    expect(compile).toMatch(/^ *executable=ast-mcp$/mu);
    expect(compile).toContain("oven/bun:");
    expect(compile).toContain('Bun.CryptoHasher("sha256")');
    expect(native.strategy).toEqual(job(standalone, "qualify").strategy);
    expect(
      native.steps?.find((step) =>
        step.uses?.startsWith("actions/upload-artifact@"),
      )?.with?.name,
    ).toBe("${{ inputs.artifact_prefix }}standalone-bun-${{ matrix.target }}");
    expect(
      build.steps?.find((step) =>
        step.uses?.startsWith("actions/download-artifact@"),
      )?.with?.pattern,
    ).toBe("${{ inputs.artifact_prefix }}standalone-bun-*");
    const qualify = job(standalone, "qualify");
    expect(qualify.needs).toBe("build");
    const matrix = qualify.strategy?.matrix;
    expect(
      typeof matrix === "object" &&
        matrix.include?.map(({ target }) => target).sort(),
    ).toEqual(targets);
    expect(
      qualify.steps
        ?.filter((step) =>
          step.run?.includes("bun scripts/build/qualify-standalone.ts"),
        )
        .map(({ run }) => run?.includes("--smoke")),
    ).toEqual([true, true]);

    const upload = build.steps?.find((step) =>
      step.uses?.startsWith("actions/upload-artifact@"),
    );
    const qualified = qualify.steps?.find((step) =>
      step.uses?.startsWith("actions/download-artifact@"),
    );
    expect(upload?.with?.name).toBe(
      "${{ inputs.artifact_prefix }}standalone-release-matrix",
    );
    expect(qualified?.with?.name).toBe(upload?.with?.name);
    for (const name of ["publish"]) {
      expect(
        job(release, name).steps?.some(
          (step) =>
            step.with?.name ===
            "${{ inputs.channel }}-standalone-release-matrix",
        ),
      ).toBe(true);
    }
  });

  test("historical smoke tests use current drivers without replacing build inputs", async () => {
    const steps = job(standalone, "qualify").steps!;
    const index = steps.findIndex((step) => step.run?.includes("git archive"));
    expect(index).toBeGreaterThan(
      steps.findIndex((step) => step.run?.includes("context.ts apply")),
    );
    expect(index).toBeLessThan(
      steps.findIndex((step) => step.run?.includes("--smoke")),
    );
    expect(steps[index]?.if).toBe("inputs.ref != github.sha");
    const command = steps[index]!.run!;
    expect(command).toContain(
      'git archive "$GITHUB_SHA" scripts/build/qualify-standalone.ts scripts/build/standalone-plan.ts scripts/build/qualify-npm.ts | tar -x',
    );
    for (const name of ["compile", "build"]) {
      expect(
        job(standalone, name).steps?.some((step) =>
          step.run?.includes("git archive"),
        ),
      ).toBeFalse();
    }
    const fixture = await mkdtemp(join(tmpdir(), "historical-smoke-"));
    try {
      await mkdir(join(fixture, "scripts/build"), { recursive: true });
      await writeFile(
        join(fixture, "scripts/build/qualify-standalone.ts"),
        "legacy",
      );
      await writeFile(join(fixture, "package.json"), "candidate");
      await $`bash -c ${command}`
        .cwd(fixture)
        .env({
          ...process.env,
          GIT_DIR: (await $`git rev-parse --absolute-git-dir`.text()).trim(),
          GITHUB_SHA: "HEAD",
        })
        .quiet();
      for (const file of [
        "qualify-standalone.ts",
        "standalone-plan.ts",
        "qualify-npm.ts",
      ]) {
        expect(
          await readFile(join(fixture, "scripts/build", file), "utf8"),
        ).toBe(await readFile(join("scripts/build", file), "utf8"));
      }
      expect(await readFile(join(fixture, "package.json"), "utf8")).toBe(
        "candidate",
      );
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

  test("qualifies the npm matrix before publication and verifies the registry", () => {
    const publish = job(release, "publish");
    expect(publish.needs).toEqual([
      "release",
      "validate",
      "build",
      "consumers",
      "standalone",
      "benchmarks",
      "reserve",
    ]);
    expect(publish.permissions?.["id-token"]).toBe("write");
    expect(publish.steps?.map((step) => step.run).join("\n")).toContain(
      "scripts/release/publish-npm.ts",
    );
    expect(job(release, "verify-registry")).toMatchObject({
      needs: ["release", "publish"],
      uses: "./.github/workflows/standalone.yml",
      with: {
        registry_version: "${{ needs.publish.outputs.registry_version }}",
      },
    });
  });

  test("the same gates and release context apply to both channels", () => {
    const context = "${{ needs.release.outputs.context }}";
    for (const name of [
      "validate",
      "build",
      "consumers",
      "standalone",
      "benchmarks",
      "verify-registry",
    ]) {
      const gate = job(release, name);
      if (name === "validate" || name === "build") {
        expect(gate.needs).toEqual(["release", "recovery"]);
        expect(gate.if).toBe("needs.recovery.outputs.mode == 'qualify'");
      } else expect(gate.if).toBeUndefined();
      if (gate.uses) expect(gate.with?.release_context).toBe(context);
      else
        expect(
          gate.steps?.find(
            (step) => step.run === "bun scripts/release/context.ts apply",
          )?.env?.RELEASE_CONTEXT,
        ).toBe(context);
    }
    for (const [source, names] of [
      [standalone, ["compile", "build", "qualify"]],
      [consumers, ["consumers"]],
    ] as const) {
      for (const name of names) {
        const steps = job(source, name).steps!;
        const apply = steps.findIndex(
          (step) => step.run === "bun scripts/release/context.ts apply",
        );
        expect(steps[apply]?.env?.RELEASE_CONTEXT).toBe(
          "${{ inputs.release_context }}",
        );
        expect(apply).toBeLessThan(
          steps.findIndex((step) => step.run?.includes("bun ci")),
        );
      }
    }
    expect(job(release, "standalone")).toMatchObject({
      needs: ["release", "build"],
      uses: "./.github/workflows/standalone.yml",
      with: {
        ref: "${{ needs.release.outputs.candidate_sha }}",
        package_artifact_name: "${{ inputs.channel }}-release-candidate",
        artifact_prefix: "${{ inputs.channel }}-",
      },
    });
    expect(job(release, "standalone").with?.native_npm).toBeUndefined();
    expect(
      (
        standalone.on.workflow_call as {
          inputs: { native_npm: { default: boolean } };
        }
      ).inputs.native_npm.default,
    ).toBe(true);
  });
});

describe("executed CI acceptance contracts", () => {
  test("declared qualifiers use package test policy and select the intended behavior", async () => {
    const root = await mkdtemp(join(tmpdir(), "ast-mcp-workflow-tests-"));
    const marker = join(root, "executed");
    const manifest = (await Bun.file(
      new URL("../../package.json", import.meta.url),
    ).json()) as { scripts: { test: string } };
    const cli = "CLI mcp subcommand remains alive for a stdio handshake";
    const native = "calls native code intelligence through the server";
    const fixture = (names: string[]) =>
      `import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
${names
  .map(
    (name) => `test(${JSON.stringify(name)}, () => {
expect(process.env.AST_MCP_FIXTURE_TEST_POLICY).toBe("active");
appendFileSync(process.env.AST_MCP_FIXTURE_TEST_MARKER!, ${JSON.stringify(name)});
});`,
  )
  .join("\n")}`;
    try {
      await Promise.all([
        mkdir(join(root, "tests/integration"), { recursive: true }),
        mkdir(join(root, "tests/tooling"), { recursive: true }),
        writeFile(
          join(root, "package.json"),
          JSON.stringify({
            scripts: {
              test: `AST_MCP_FIXTURE_TEST_POLICY=active ${manifest.scripts.test}`,
            },
          }),
        ),
      ]);
      await Promise.all([
        writeFile(
          join(root, "tests/integration/mcp.test.ts"),
          fixture([cli, native]) +
            '\ntest("unrelated behavior", () => { throw new Error("qualifier filter missing"); });',
        ),
        writeFile(
          join(root, "tests/integration/package-consumers.test.ts"),
          fixture(["packed consumer"]),
        ),
      ]);
      for (const [source, jobName, stepName, expected] of [
        [ci, "package-native", "Verify CLI MCP stdio handshake", cli],
        [ci, "package-native", "Verify native MCP stdio handshake", native],
        [release, "validate", "Mandatory CLI MCP stdio handshake", cli],
        [
          release,
          "validate",
          "Mandatory native MCP stdio initialize, tools, and workspace handshake",
          native,
        ],
        [
          consumers,
          "consumers",
          "Qualify packed production installation",
          "packed consumer",
        ],
      ] as const) {
        const step = job(source, jobName).steps?.find(
          (s) => s.name === stepName,
        );
        if (!step?.run) throw new Error(`Missing qualifier: ${stepName}`);
        await writeFile(marker, "");
        const result = await $`${{ raw: step.run }}`
          .cwd(root)
          .env({ ...process.env, AST_MCP_FIXTURE_TEST_MARKER: marker })
          .quiet()
          .nothrow();
        expect(result.exitCode).toBe(0);
        expect(await readFile(marker, "utf8")).toBe(expected);
      }
    } finally {
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  });

  function fullOutputs(): Record<string, string> {
    const inputs = (
      consumers.on.workflow_call as { inputs: { matrix: { default: string } } }
    ).inputs;
    return {
      package: "true",
      full: "true",
      coverage: "true",
      consumers: "true",
      native: "true",
      website: "false",
      platforms: JSON.stringify({
        include: ["macos-latest", "windows-latest"].flatMap((os) =>
          [0, 1, 2].map((shard) => ({ os, shard, shards: 3, selected: false })),
        ),
      }),
      consumer_matrix: inputs.matrix.default,
      native_matrix: JSON.stringify({
        include: ["ubuntu-latest", "macos-latest", "windows-latest"].map(
          (os) => ({ os }),
        ),
      }),
    };
  }
  type Results = Record<
    string,
    { result: string; outputs?: Record<string, string> }
  >;
  function results(outputs = fullOutputs()): Results {
    return {
      changes: { result: "success", outputs },
      "dependency-audit": { result: "success" },
      ...Object.fromEntries(
        [
          "package-static",
          "package-coverage",
          "package-platform-tests",
          "package-consumers",
          "package-native",
        ].map((name) => [name, { result: "success" }]),
      ),
      website: { result: outputs.website === "true" ? "success" : "skipped" },
    };
  }
  async function execute(
    value: Results,
    diagnostics: {
      jobs?: unknown[];
      annotations?: unknown[];
      jobsError?: boolean;
      annotationsError?: boolean;
    } = {},
  ) {
    const script = job(ci, "ci-acceptance").steps?.[0]?.with?.script;
    if (typeof script !== "string")
      throw new Error("Missing acceptance JavaScript");
    const failures: string[] = [],
      summaries: string[] = [];
    const core = {
      setFailed: (message: string) => {
        failures.push(message);
      },
      summary: {
        addRaw: (message: string) => ({
          write: async () => {
            summaries.push(message);
          },
        }),
      },
    };
    await new Function(
      "core",
      "process",
      "github",
      "context",
      "return (async () => {\n" + script + "\n})();",
    )(
      core,
      {
        env: {
          RESULTS: JSON.stringify(value),
          GITHUB_RUN_ATTEMPT: "2",
          GITHUB_JOB_NAME: "Full CI acceptance",
        },
      },
      {
        rest: {
          actions: { listJobsForWorkflowRunAttempt: "jobs" },
          checks: { listAnnotations: "annotations" },
        },
        paginate: async (
          endpoint: string,
          parameters: Record<string, unknown>,
        ) => {
          expect(parameters).toMatchObject({
            owner: "owner",
            repo: "repo",
            per_page: 100,
          });
          if (endpoint === "jobs") {
            expect(parameters).toMatchObject({ run_id: 42, attempt_number: 2 });
            if (diagnostics.jobsError) throw new Error("jobs API unavailable");
            return diagnostics.jobs ?? [];
          }
          expect(parameters.check_run_id).toBe(123);
          if (diagnostics.annotationsError)
            throw new Error("annotations API unavailable");
          return diagnostics.annotations ?? [];
        },
      },
      { repo: { owner: "owner", repo: "repo" }, runId: 42 },
    );
    return { failures, summaries };
  }
  test.each(["abandoned", "cancelled", "failure", "skipped", "missing"])(
    "acceptance reports expected and actual native status: %s",
    async (actual) => {
      const value = results();
      if (actual === "missing") delete value["package-native"];
      else value["package-native"]!.result = actual;
      const outcome = await execute(value);
      expect(outcome.failures.join("\n")).toContain(
        "package-native: expected success; actual " + actual,
      );
    },
  );
  test("acceptance reports the originating matrix job and capacity annotation", async () => {
    const value = results();
    value["package-native"]!.result = "abandoned";
    const outcome = await execute(value, {
      jobs: [
        {
          id: 123,
          name: "Native package qualification (macos-latest)",
          status: "completed",
          conclusion: "cancelled",
          runner_name: "",
          html_url: "https://github.com/owner/repo/actions/runs/42/job/123",
          steps: [],
        },
        { name: "Full CI acceptance", conclusion: null },
        { name: "Linux", conclusion: "success" },
        { name: "Release", conclusion: "skipped" },
      ],
      annotations: [
        {
          annotation_level: "failure",
          message:
            "The job was not acquired by Runner of type hosted even after multiple attempts",
        },
        {
          annotation_level: "notice",
          message:
            "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.",
        },
      ],
    });
    const report = outcome.failures.join("\n");
    expect(report).toContain(
      "package-native: expected success; actual abandoned",
    );
    expect(report).toContain(
      "Native package qualification (macos-latest): status completed; conclusion cancelled; runner not assigned",
    );
    expect(report).toContain(
      "https://github.com/owner/repo/actions/runs/42/job/123",
    );
    expect(report).toContain(
      "The job was not acquired by Runner of type hosted",
    );
    expect(report).toContain("Due to capacity constraints");
    expect(report).not.toContain("Full CI acceptance:");
    expect(outcome.summaries[0]).toContain(report);
  });
  test("acceptance reports failed steps and preserves failures when metadata APIs fail", async () => {
    const value = results();
    value["package-native"]!.result = "failure";
    const failedJob = {
      id: 123,
      name: "Native Windows",
      status: "completed",
      conclusion: "failure",
      runner_name: "hosted-1",
      html_url: "job-link",
      steps: [
        { name: "Install", conclusion: "success" },
        { name: "Qualify native dependencies", conclusion: "failure" },
        { name: "Handshake", conclusion: "skipped" },
      ],
    };
    const stepFailure = await execute(value, {
      jobs: [failedJob],
      annotationsError: true,
    });
    expect(stepFailure.failures[0]).toContain(
      "Step Qualify native dependencies: failure",
    );
    expect(stepFailure.failures[0]).toContain(
      "Runner annotations unavailable: annotations API unavailable",
    );
    expect(stepFailure.failures[0]).not.toContain("Step Install");
    const unavailable = await execute(value, { jobsError: true });
    expect(unavailable.failures[0]).toContain(
      "package-native: expected success; actual failure",
    );
    expect(unavailable.failures[0]).toContain(
      "Upstream job diagnostics unavailable: jobs API unavailable",
    );
  });
  test("only exact supported full matrices and successful gates report full completion", async () => {
    const outputs = fullOutputs();
    // Matrix order is immaterial, but every supported combination is required.
    for (const name of ["platforms", "consumer_matrix", "native_matrix"]) {
      const matrix = JSON.parse(outputs[name]!) as { include: unknown[] };
      outputs[name] = JSON.stringify({ include: matrix.include.reverse() });
    }
    const outcome = await execute(results(outputs));
    expect(outcome.failures).toEqual([]);
    expect(outcome.summaries).toEqual([
      "Full exact-head qualification completed.",
    ]);
  });
  test.each(["failure", "skipped", "missing"])(
    "failed, skipped or missing gates never produce a completion summary: %s",
    async (state) => {
      for (const name of [
        "changes",
        "dependency-audit",
        "package-static",
        "package-coverage",
        "package-platform-tests",
        "package-consumers",
        "package-native",
        "website",
      ]) {
        const value = results({ ...fullOutputs(), website: "true" });
        if (state === "missing") delete value[name];
        else value[name]!.result = state;
        const outcome = await execute(value);
        expect(outcome.failures).toHaveLength(1);
        expect(outcome.summaries).toHaveLength(1);
        expect(outcome.summaries[0]).toContain("CI qualification failed.");
        expect(outcome.summaries[0]).not.toContain("completed");
      }
    },
  );
  test.each(["package", "full", "coverage", "website", "consumers", "native"])(
    "missing and malformed selection flags cannot pass as false: %s",
    async (flag) => {
      for (const invalid of [
        undefined,
        null,
        true,
        false,
        0,
        "",
        "TRUE",
        " false ",
      ]) {
        const outputs = fullOutputs();
        for (const name of [
          "package",
          "full",
          "coverage",
          "website",
          "consumers",
          "native",
        ])
          outputs[name] = "false";
        if (invalid === undefined) delete outputs[flag];
        else Object.assign(outputs, { [flag]: invalid });
        const value = results(outputs);
        for (const [name, result] of Object.entries(value))
          if (name !== "changes" && name !== "dependency-audit")
            result.result = "skipped";
        const outcome = await execute(value);
        expect(outcome.failures.join("\n")).toContain(
          flag + " must be an exact boolean string",
        );
        expect(outcome.summaries).toHaveLength(1);
        expect(outcome.summaries[0]).toContain("CI qualification failed.");
        expect(outcome.summaries[0]).not.toContain("completed");
      }
    },
  );
  test.each(["package", "coverage", "consumers", "native"])(
    "a full label cannot disable a required flag: %s",
    async (flag) => {
      const outcome = await execute(
        results({ ...fullOutputs(), [flag]: "false" }),
      );
      expect(outcome.failures.join("\n")).toContain(
        "Full qualification requires " + flag,
      );
      expect(outcome.summaries.join("\n")).not.toContain(
        "Full exact-head qualification completed.",
      );
    },
  );
  test.each(["platforms", "consumer_matrix", "native_matrix"])(
    "reduced, duplicate, unsupported and malformed full matrix entries fail: %s",
    async (name) => {
      const original = JSON.parse(fullOutputs()[name]!) as {
        include: Record<string, unknown>[];
      };
      const invalid = [
        JSON.stringify({ include: original.include.slice(1) }),
        JSON.stringify({
          include: [...original.include.slice(0, -1), original.include[0]],
        }),
        JSON.stringify({
          include: [
            { ...original.include[0], unsupported: true },
            ...original.include.slice(1),
          ],
        }),
        JSON.stringify({
          include: [
            {
              ...original.include[0],
              ...(name === "consumer_matrix"
                ? { installer: "unsupported" }
                : { os: "unsupported" }),
            },
            ...original.include.slice(1),
          ],
        }),
        JSON.stringify({ include: "not-an-array" }),
        "invalid JSON",
      ];
      for (const matrix of invalid) {
        const outcome = await execute(
          results({ ...fullOutputs(), [name]: matrix }),
        );
        expect(outcome.failures.join("\n")).toContain(
          name + " does not match the full supported matrix",
        );
        expect(outcome.summaries.join("\n")).not.toContain("completed");
      }
    },
  );
  test("selected and no-package acceptance retain their explicit qualification boundaries", async () => {
    const selected = results({
      ...fullOutputs(),
      full: "false",
      coverage: "false",
      consumers: "false",
      native: "false",
    });
    selected["package-platform-tests"]!.result = "skipped";
    selected["package-consumers"]!.result = "skipped";
    selected["package-native"]!.result = "skipped";
    const partial = await execute(selected);
    expect(partial.failures).toEqual([]);
    expect(partial.summaries).toEqual([
      "Library checks completed. Platform matrix not requested.",
    ]);
    selected.changes!.outputs!.package = "false";
    for (const name of [
      "package-static",
      "package-coverage",
      "package-platform-tests",
    ])
      selected[name]!.result = "skipped";
    const documentation = await execute(selected);
    expect(documentation.failures).toEqual([]);
    expect(documentation.summaries).toEqual([
      "Documentation/website scope completed; package qualification was not requested.",
    ]);
  });
});
describe("release workflow contracts", () => {
  test("dispatch binds the main tip or explicit commit and forces every cohort", () => {
    expect(ci.on.workflow_dispatch).toEqual({
      inputs: {
        expected_sha: {
          description: "Exact branch or tag commit to validate",
          required: false,
          type: "string",
        },
        stable_sha: {
          description:
            "Recover an approved release merge after its verified canary",
          required: false,
          type: "string",
        },
        canary_sha: {
          description:
            "Recover a main commit as a canary. Leave all inputs blank for the main tip.",
          required: false,
          type: "string",
        },
      },
    });
    const changes = job(ci, "changes");
    for (const cohort of ["package", "templates", "website"])
      expect(changes.outputs?.[cohort]).toContain(
        "github.event_name == 'workflow_dispatch' && 'true'",
      );
    expect(
      changes.steps?.find((s) => s.uses?.startsWith("dorny/paths-filter@"))?.if,
    ).toBe(
      "github.event_name == 'push' || github.event_name == 'pull_request'",
    );
    const verification = changes.steps?.find((s) => s.env?.EXPECTED_SHA);
    expect(verification?.if).toBe("github.event_name == 'workflow_dispatch'");
    expect(verification?.env?.EXPECTED_SHA).toBe("${{ inputs.expected_sha }}");
    expect(verification?.env?.CANARY_SHA).toBe("${{ inputs.canary_sha }}");
    expect(verification?.env?.STABLE_SHA).toBe("${{ inputs.stable_sha }}");
    expect(verification?.run).toContain("git rev-parse HEAD");
    expect((ci as Workflow & { "run-name": string })["run-name"]).toContain(
      "format('Canary recovery {0}', inputs.canary_sha || github.sha)",
    );
    expect(verification?.run).toContain('"$EXPECTED_SHA"');
    expect(verification?.run).toContain('"$GITHUB_REF" = refs/heads/main');
  });
  test("dispatch rejects stale event or checkout commits", async () => {
    const verification = job(ci, "changes").steps?.find(
      (s) => s.env?.EXPECTED_SHA,
    );
    if (!verification?.run) throw new Error("Missing dispatch verification");
    const head = (await $`git rev-parse HEAD`.text()).trim();
    const other = head === "a".repeat(40) ? "b".repeat(40) : "a".repeat(40);
    for (const [event, expected, recovery, ref, exitCode, stable = ""] of [
      [head, head, "", "refs/heads/main", 0],
      [head, head, "", "refs/heads/feature", 0],
      [head, head, "", "refs/tags/qualification", 0],
      [other, head, "", "refs/heads/main", 1],
      [other, other, "", "refs/heads/main", 1],
      [head, "", head, "refs/heads/main", 0],
      [head, "", other, "refs/heads/main", 1],
      [head, "", "ast-mcp-v0.6.1", "refs/heads/main", 1],
      [head, "", head, "refs/heads/other", 1],
      [head, "", "", "refs/heads/main", 0],
      [head, "", "", "refs/heads/feature", 1],
      [head, "", "", "refs/tags/main", 1],
      [head, "", "", "refs/heads/main", 0, head],
      [head, "", "", "refs/heads/main", 1, other],
      [head, "", "", "refs/heads/feature", 1, head],
      [head, head, "", "refs/heads/main", 1, head],
      [head, "", head, "refs/heads/main", 1, head],
      [head, head, head, "refs/heads/main", 1, head],
      [head, head, head, "refs/heads/main", 1],
    ] as const) {
      const result = await $`bash -c ${verification.run}`
        .env({
          ...process.env,
          GITHUB_SHA: event,
          GITHUB_REF: ref,
          EXPECTED_SHA: expected,
          CANARY_SHA: recovery,
          STABLE_SHA: stable,
        })
        .quiet()
        .nothrow();
      expect(result.exitCode).toBe(exitCode);
      if (exitCode) expect(result.stderr.toString()).toContain("::error::");
      else if (!expected) expect(result.stdout.toString().trim()).toBe(head);
    }
  });
  test("every CI checkout uses requested head", () => {
    let checkouts = 0;
    for (const candidate of Object.values(ci.jobs))
      for (const step of candidate.steps ?? []) {
        if (!step.uses?.startsWith("actions/checkout@")) continue;
        checkouts++;
        expect(step.with?.ref).toBe(
          "${{ github.event.pull_request.head.sha || inputs.expected_sha || github.sha }}",
        );
      }
    expect(checkouts).toBeGreaterThanOrEqual(6);
  });
  test.each(["true", "false"])(
    "actual platform launcher executes the same single test file in selected=%s mode",
    async (selected) => {
      const launcher = job(ci, "package-platform-tests").steps?.find(
        (step) => step.env?.SELECTED,
      )?.run;
      if (!launcher) throw new Error("Missing platform test launcher");
      const files = discoverTestFiles();
      const testPath = "tests/tooling/test-shard.test.ts";
      const shard = files.indexOf(testPath);
      if (shard < 0)
        throw new Error("Launcher regression test is not discoverable");
      const result = await $`bash -c ${launcher}`
        .env({
          ...process.env,
          AST_MCP_SKIP_PACKAGE_SMOKE: "1",
          AST_MCP_SELECTED_TESTS: JSON.stringify([testPath]),
          SELECTED: selected,
          SHARD: String(shard),
          SHARDS: String(files.length),
        })
        .quiet()
        .nothrow();
      expect({
        exitCode: result.exitCode,
        stderr: result.stderr.toString(),
      }).toMatchObject({ exitCode: 0 });
      expect(result.stdout.toString()).toContain(
        selected === "true"
          ? "Running test shard index 0 of 1: 1 files"
          : `Running test shard index ${shard} of ${files.length}: 1 files`,
      );
    },
  );
  test("PR selection preserves full final acceptance and safe selected argv", () => {
    const changes = job(ci, "changes");
    expect(changes.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
      actions: "read",
    });
    expect(
      changes.steps?.find(
        (step) => step.run === "bun scripts/testing/ci-selection.ts",
      )?.env?.GITHUB_TOKEN,
    ).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(job(ci, "package-platform-tests").strategy?.matrix).toBe(
      "${{ fromJSON(needs.changes.outputs.platforms) }}",
    );
    expect(job(ci, "package-native").if).toContain("outputs.native");
    expect(job(ci, "package-consumers").if).toContain("outputs.consumers");
    const coverage = job(ci, "package-coverage").steps ?? [];
    expect(
      coverage.find((step) => step.run?.startsWith("bun run test:coverage "))
        ?.if,
    ).toContain("coverage == 'true'");
    expect(
      coverage.find((step) => step.run?.endsWith("--selected"))?.env
        ?.AST_MCP_SELECTED_TESTS,
    ).toBe("${{ needs.changes.outputs.selected_tests }}");
    const acceptance = job(ci, "ci-acceptance");
    expect(acceptance.if).toBe("always()");
    expect(acceptance).toMatchObject({
      name: "${{ format('{0} CI acceptance [PR {1}; base {2}; website {3}]', needs.changes.outputs.package != 'true' && 'No package' || needs.changes.outputs.full == 'true' && 'Full' || 'Selected', github.event.pull_request.number || 0, github.event.pull_request.base.sha || github.sha, needs.changes.outputs.website == 'true' && 'true' || 'false') }}",
    });
    expect(acceptance.steps?.[0]?.with?.script).toContain(
      "results[key]?.result !== expected",
    );
    expect(job(ci, "release").needs).toContain("ci-acceptance");
  });
  test("capacity retry uses trusted workflow code and narrowly scoped permissions", async () => {
    const retry = await workflow("ci-capacity-retry");
    expect(retry.on).toEqual({
      workflow_run: { workflows: ["CI"], types: ["completed"] },
    });
    expect(retry.permissions).toEqual({});
    const handler = job(retry, "retry");
    expect(handler.permissions).toEqual({
      actions: "write",
      checks: "read",
      contents: "read",
    });
    const checkout = handler.steps?.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout?.with).toEqual({
      ref: "${{ github.workflow_sha }}",
      "persist-credentials": false,
    });
    expect(
      handler.steps?.some((step) =>
        /download-artifact|bun ci|bun install/.test(
          step.uses ?? step.run ?? "",
        ),
      ),
    ).toBe(false);
    expect(
      handler.steps?.find(
        (step) => step.run === "bun scripts/testing/ci-capacity-retry.ts",
      )?.env?.GITHUB_TOKEN,
    ).toBe("${{ github.token }}");
    expect(job(ci, "ci-acceptance").permissions).toEqual({
      actions: "read",
      checks: "read",
    });
  });
  test("every accepted main push enters publication regardless of paths or skip markers", () => {
    expect(job(ci, "release").if).toBe(
      "${{ !cancelled() && github.ref == 'refs/heads/main' && (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && !inputs.expected_sha && !inputs.stable_sha)) && needs.ci-acceptance.result == 'success' }}",
    );
    expect(job(release, "publish").if).toBeUndefined();
  });
  test("the reconciler uses trusted main code on pushes and a fallback schedule", async () => {
    const reconcile = await workflow("canary-reconcile");
    expect(reconcile.on).toHaveProperty("workflow_dispatch");
    expect(reconcile.on.pull_request).toMatchObject({
      paths: expect.arrayContaining([".github/workflows/canary-reconcile.yml"]),
    });
    const check = job(reconcile, "check-history");
    expect(check.if).toBe("github.event_name == 'pull_request'");
    expect(check.permissions).toEqual({ contents: "read" });
    expect(check.steps?.[0]?.with?.["persist-credentials"]).toBeFalse();
    expect(check.steps?.at(-1)?.run).toContain("mainHistory");
    expect(reconcile.on.push).toEqual({ branches: ["main"] });
    expect(reconcile.on.schedule).toEqual([{ cron: "17,47 * * * *" }]);
    expect(reconcile.concurrency).toEqual({
      group: "canary-reconcile${{ github.event.pull_request.number || '' }}",
      queue: "max",
    });
    const handler = job(reconcile, "reconcile");
    expect(handler.if).toBe("github.ref == 'refs/heads/main'");
    expect(handler.permissions).toEqual({
      actions: "write",
      contents: "write",
    });
    expect(handler.steps?.[0]?.with).toMatchObject({
      ref: "${{ github.sha }}",
      "fetch-depth": 0,
      "persist-credentials": false,
    });
    expect(handler.steps?.at(-1)?.run).toBe(
      "bun scripts/release/canary-controller.ts reconcile",
    );
    expect(job(release, "reserve").steps?.at(-1)?.run).toBe(
      "bun scripts/release/canary-controller.ts reserve",
    );
  });
  test("main runs and recoveries retain their qualification requests", () => {
    expect(ci.concurrency).toEqual({
      group:
        "ci-${{ github.workflow }}-${{ inputs.expected_sha || (github.event_name == 'pull_request' && github.ref) || github.run_id }}",
      "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
    });
    expect(release.concurrency).toEqual({
      group: "ast-mcp-release",
      queue: "max",
    });
  });
  test("only proven merges pass through stable qualification to assets and documentation", () => {
    expect(
      job(ci, "changes").steps?.find((step) => step.run?.includes("stable.ts"))
        ?.if,
    ).toBe(
      "github.event_name == 'workflow_dispatch' && inputs.expected_sha != '' && github.ref == 'refs/heads/chore/changesets-release'",
    );
    const steps = job(ci, "changes").steps!;
    expect(
      steps.find(
        (step) => step.name === "Verify trusted Changesets release dispatch",
      )?.if,
    ).toBe(
      "github.event_name == 'workflow_dispatch' && inputs.expected_sha != '' && github.ref == 'refs/heads/chore/changesets-release'",
    );
    const intent = steps.find(
      (step) => step.name === "Check PR release intent",
    );
    expect(intent?.if).toBe(
      "github.event_name == 'pull_request' || (inputs.expected_sha != '' && github.ref != 'refs/heads/chore/changesets-release')",
    );
    expect(intent?.env?.BASE_SHA).toContain("refs/remotes/origin/main");
    expect(intent?.env?.HEAD_SHA).toContain("inputs.expected_sha");
    expect(intent?.run).toContain(
      'git merge-base --is-ancestor "$HEAD_SHA" "$BASE_SHA"',
    );
    const proof = job(ci, "release-proof");
    expect(proof.needs).toEqual(["ci-acceptance", "release"]);
    const historical = proof.steps!.findIndex(
      (step) =>
        step.with?.["bun-version-file"] ===
        "${{ runner.temp }}/generator/package.json",
    );
    expect(proof.steps![historical - 1]?.env?.SOURCE_SHA).toBe(
      "${{ inputs.stable_sha || inputs.canary_sha }}",
    );
    expect(proof.steps![historical - 1]?.run).toContain(
      'git show "$SOURCE_SHA^1:package.json"',
    );
    expect(proof.steps![historical + 1]?.run).toContain(
      "BASE_BUN=$RUNNER_TEMP/generator/bun",
    );
    expect(proof.steps![historical + 2]?.with?.["bun-version-file"]).toBe(
      "package.json",
    );
    expect(proof.if).toContain("needs.release.result == 'success'");
    expect(proof.if).toContain("inputs.stable_sha != ''");
    expect(job(ci, "stable")).toMatchObject({
      needs: "release-proof",
      uses: job(ci, "release").uses,
      with: {
        channel: "stable",
        source_sha: "${{ needs.release-proof.outputs.approved }}",
      },
    });
    const assets = job(ci, "github-release");
    expect(assets.needs).toBe("stable");
    expect(assets.if).toContain("needs.stable.outputs.evidence_url != ''");
    expect(assets.steps?.map((step) => step.run).join(" ")).toMatch(
      /draft[\s\S]*attach[\s\S]*promote/u,
    );
    expect(job(ci, "benchmark-docs").needs).toEqual([
      "stable",
      "github-release",
    ]);
  });
  test("the registered CI workflow resolves one immutable context", () => {
    expect(job(ci, "release").uses).toBe("./.github/workflows/release.yml");
    expect(job(ci, "release").with).toEqual({
      channel: "canary",
      library_checked_sha:
        "${{ needs.ci-acceptance.outputs.library_checked_sha }}",
      source_sha: "${{ inputs.canary_sha || github.sha }}",
    });
    expect(Object.keys(release.on)).toEqual(["workflow_call"]);
    const creator = job(release, "release");
    expect(creator.outputs?.context).toBe(
      "${{ steps.resolve.outputs.context }}",
    );
    expect(creator.outputs?.candidate_sha).toBe(
      "${{ fromJSON(steps.resolve.outputs.context).sourceSha }}",
    );
    expect(creator.steps?.find((step) => step.id === "resolve")).toMatchObject({
      run: "bun scripts/release/context.ts resolve",
      env: { RELEASE_CHANNEL: "${{ inputs.channel }}" },
    });
  });
  test("qualifiers select the exact candidate from the trusted main checkout", async () => {
    const candidateAction = "./.github/actions/checkout-release-candidate";
    for (const [source, name, sha] of [
      [release, "release", "${{ inputs.source_sha }}"],
      [release, "benchmarks", "${{ needs.release.outputs.candidate_sha }}"],
      [release, "validate", "${{ needs.release.outputs.candidate_sha }}"],
      [release, "build", "${{ needs.release.outputs.candidate_sha }}"],
      [standalone, "compile", "${{ inputs.ref }}"],
      [standalone, "build", "${{ inputs.ref }}"],
      [standalone, "qualify", "${{ inputs.ref }}"],
      [consumers, "consumers", "${{ inputs.release_sha }}"],
    ] as const) {
      const steps = job(source, name).steps ?? [];
      const selection = steps.findIndex(
        (step) => step.uses === candidateAction,
      );
      expect(selection).toBeGreaterThan(0);
      const checkout = name === "benchmarks" ? steps[0] : steps[selection - 1];
      expect(checkout?.uses).toStartWith("actions/checkout@");
      expect(checkout?.with).toMatchObject({
        ref: "${{ github.sha }}",
        "fetch-depth": 0,
        "persist-credentials": false,
      });
      expect(steps[selection]?.with?.sha).toBe(sha);
      expect(steps[selection + 1]?.uses).toStartWith(
        source === consumers ? "actions/setup-node@" : "oven-sh/setup-bun@",
      );
      if (source === consumers) {
        expect(steps[selection]?.if).toBe("inputs.release_sha != ''");
        expect(steps[selection - 1]?.if).toBe("inputs.release_sha != ''");
        expect(steps[selection - 2]).toMatchObject({
          if: "inputs.release_sha == ''",
          with: { ref: "${{ inputs.checkout_ref || github.sha }}" },
        });
      }
      if (source === standalone) {
        expect(steps[selection]?.if).toBeUndefined();
        expect(steps[selection - 1]?.if).toBeUndefined();
        expect(selection).toBe(1);
      }
    }
    for (const name of ["reserve", "publish"]) {
      const steps = job(release, name).steps!;
      expect(steps[0]?.with?.ref).toBe("${{ github.sha }}");
      expect(steps.some((step) => step.uses === candidateAction)).toBe(false);
    }
    expect(job(release, "reserve").permissions).toEqual({ contents: "write" });
    expect(
      job(release, "publish").steps?.find((step) => step.id === "publish")?.env
        ?.CANARY_MODE,
    ).toBe("${{ needs.reserve.outputs.mode }}");
    const action = Bun.YAML.parse(
      await Bun.file(
        new URL(
          "../../.github/actions/checkout-release-candidate/action.yml",
          import.meta.url,
        ),
      ).text(),
    ) as { runs: { steps: Step[] } };
    const guard = action.runs.steps[0];
    expect(guard?.env?.CANDIDATE_SHA).toBe("${{ inputs.sha }}");
    expect(guard?.run).toContain('"$GITHUB_REF" != refs/heads/main');
    expect(guard?.run).toContain('"$(git rev-parse HEAD)" != "$GITHUB_SHA"');
    expect(guard?.run).toContain("^[0-9a-f]{40}$");
    expect(guard?.run).toMatch(
      /git merge-base --is-ancestor[^\n]*[\s\S]+git switch --detach/,
    );
  });
  test("reruns authenticate evidence before qualification and pin downstream downloads to the verified run", () => {
    const recovery = job(release, "recovery");
    expect(recovery.permissions).toEqual({ actions: "read", contents: "read" });
    expect(recovery.steps?.[0]?.with?.ref).toBe("${{ github.sha }}");
    expect(recovery.steps?.at(-1)?.run).toBe(
      "bun scripts/release/record-evidence.ts lookup",
    );
    expect(
      (
        release.on.workflow_call as {
          outputs: Record<string, { value: string }>;
        }
      ).outputs.receipt?.value,
    ).toBe(
      "${{ jobs.recovery.outputs.receipt || jobs.benchmarks.outputs.receipt || jobs.evidence.outputs.receipt }}",
    );
    for (const [name, action, count] of [
      ["github-release", "assets", 3],
      ["benchmark-docs", "docs", 1],
    ] as const) {
      const steps = job(ci, name).steps!;
      const downloads = steps.filter((step) =>
        step.uses?.startsWith("actions/download-artifact@"),
      );
      expect(downloads).toHaveLength(count);
      for (const step of downloads)
        expect(step.with).toMatchObject({
          "github-token": "${{ github.token }}",
          "run-id": "${{ fromJSON(needs.stable.outputs.receipt).runId }}",
        });
      const verify = steps.findIndex(
        (step) => step.run === "bun scripts/release/recovery.ts " + action,
      );
      expect(verify).toBeGreaterThan(steps.indexOf(downloads.at(-1)!));
      expect(steps[verify]?.env?.RECEIPT).toBe(
        "${{ needs.stable.outputs.receipt }}",
      );
      expect(verify).toBeLessThan(
        steps.findIndex((step) => step.run?.includes("release-candidate.ts")),
      );
    }
  });
  test("benchmarks gate every publication and preserve failure evidence", () => {
    const benchmark = job(release, "benchmarks");
    expect(benchmark.needs).toEqual(["release", "build"]);
    expect(
      benchmark.steps?.find((step) =>
        step.uses?.startsWith("actions/download-artifact@"),
      )?.with,
    ).toMatchObject({
      name: "${{ inputs.channel }}-release-candidate",
      path: "package-artifact",
    });
    expect(benchmark.permissions).toEqual({
      actions: "read",
      contents: "read",
    });
    const retry = benchmark.steps!.findIndex((step) => step.id === "retry");
    expect(retry).toBeGreaterThan(0);
    expect(benchmark.steps![retry]).toMatchObject({
      if: "github.run_attempt != '1'",
      run: "bun scripts/release/record-evidence.ts lookup",
    });
    expect(retry).toBeLessThan(
      benchmark.steps!.findIndex((step) =>
        step.uses?.includes("checkout-release-candidate"),
      ),
    );
    expect(job(release, "reserve").if).toBe(
      "needs.benchmarks.outputs.evidence_url == ''",
    );
    const measure = benchmark.steps?.find(
      (step) => step.name === "Measure and gate the packed release library",
    );
    expect(measure?.run).toContain(
      'git worktree add --detach "$controller" "$GITHUB_SHA"',
    );
    expect(measure?.run).toContain(
      'bun "$controller/scripts/release/release-candidate.ts" benchmark package-artifact',
    );
    expect(measure?.if).toBe("steps.retry.outputs.mode != 'reuse'");
    expect(measure?.env?.RELEASE_CONTEXT).toBe(
      "${{ needs.release.outputs.context }}",
    );
    expect(
      benchmark.steps?.find((step) =>
        step.uses?.startsWith("actions/upload-artifact@"),
      )?.if,
    ).toBe("always() && steps.retry.outputs.mode != 'reuse'");
    const failure = benchmark.steps?.find((step) =>
      step.run?.includes("Release benchmark gate failed"),
    );
    expect(failure?.if).toBe("failure()");
    expect(failure?.run).toContain("$GITHUB_STEP_SUMMARY");
    expect(failure?.run).toContain("release-benchmark-evidence");
    expect(benchmark.steps?.at(-1)).toBe(failure);
    expect(job(release, "publish").needs).toContain("benchmarks");
    expect(job(release, "pending")).toMatchObject({
      needs: ["release", "publish"],
      permissions: { actions: "read", contents: "write" },
    });
    expect(job(release, "pending").steps?.at(-1)?.run).toBe(
      "bun scripts/release/record-evidence.ts reserve",
    );
    expect(job(release, "verified")).toMatchObject({
      name: "Verified ${{ needs.publish.outputs.digest }}",
      needs: ["publish", "pending", "verify-registry"],
      permissions: {},
    });
    expect(job(release, "evidence")).toMatchObject({
      needs: ["release", "verified"],
      permissions: { actions: "read", contents: "read" },
    });
    expect(release.permissions).toEqual({});
    for (const [name, gate] of Object.entries(release.jobs))
      if (
        ![
          "publish",
          "reserve",
          "verified",
          "pending",
          "evidence",
          "recovery",
          "benchmarks",
        ].includes(name)
      )
        expect(gate.permissions).toEqual({ contents: "read" });
  });
  test("packed qualification uses checkout Bun on each platform and installer", () => {
    const qualification = job(consumers, "consumers");
    expect(qualification.strategy?.["fail-fast"]).toBe(false);
    expect(qualification.strategy?.matrix).toBe(
      "${{ fromJSON(inputs.matrix) }}",
    );
    const inputs = (
      consumers.on.workflow_call as {
        inputs: Record<
          string,
          { default?: string; required?: boolean; type?: string }
        >;
      }
    ).inputs;
    const combinations = JSON.parse(inputs.matrix!.default!).include;
    const platforms = [
      { os: "macos-15", platform: "darwin", arch: "arm64" },
      { os: "ubuntu-24.04-arm", platform: "linux", arch: "arm64" },
      { os: "ubuntu-24.04", platform: "linux", arch: "x64" },
      { os: "windows-2025", platform: "win32", arch: "x64" },
    ];
    expect(combinations).toEqual(
      platforms.flatMap((platform) =>
        ["bun", "npm"].map((installer) => ({ platform, installer })),
      ),
    );
    const steps = qualification.steps ?? [];
    const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.ref).toBe(
      "${{ inputs.checkout_ref || github.sha }}",
    );
    expect(inputs.artifact_name).toEqual({ required: true, type: "string" });
    expect(inputs.checkout_ref).toMatchObject({
      required: false,
      type: "string",
    });
    expect(inputs.release_sha).toMatchObject({
      required: false,
      type: "string",
    });
    expect(inputs.matrix).toMatchObject({ required: false, type: "string" });
    expect(job(release, "consumers").with?.release_sha).toBe(
      "${{ needs.release.outputs.candidate_sha }}",
    );
    expect(job(ci, "package-consumers").with?.release_sha).toBeUndefined();
    expect(job(ci, "package-consumers").with?.matrix).toBe(
      "${{ needs.changes.outputs.consumer_matrix }}",
    );
    expect(job(ci, "package-platform-tests").if).toBe(
      "${{ needs.changes.outputs.full == 'true' }}",
    );
    const selection = job(ci, "changes").steps?.find(
      (step) => step.id === "selection",
    );
    expect(selection?.env?.CI_LIBRARY_ONLY).toBe(
      "${{ github.event_name != 'workflow_dispatch' || !inputs.expected_sha || github.ref == 'refs/heads/chore/changesets-release' }}",
    );
    const architecture = steps.find((s) => s.env?.EXPECTED_ARCH);
    expect(architecture?.run).toContain(
      "process.arch !== process.env.EXPECTED_ARCH",
    );
    expect(architecture?.run).toContain(
      "process.platform !== process.env.EXPECTED_PLATFORM",
    );
    expect(architecture?.run).toContain("glibcVersionRuntime");
    expect(
      steps
        .filter((step) => step.uses?.startsWith("oven-sh/setup-bun@"))
        .map((step) => step.with),
    ).toEqual([{ "bun-version-file": "package.json" }]);
    const configure = steps.find(
      (step) => step.name === "Configure isolated artifact test",
    );
    expect(configure?.run).toContain("AST_MCP_PACKAGE_ARCHIVE=");
    const smoke = steps.find(
      (s) => s.name === "Qualify packed production installation",
    );
    expect(smoke?.run).toBeDefined();
    expect(smoke?.env?.AST_MCP_SKIP_PACKAGE_SMOKE).toBe("0");
    expect(smoke?.env?.AST_MCP_CONSUMER_INSTALLER).toBe(
      "${{ matrix.installer }}",
    );
    expect(steps.some((s) => s.run?.includes("checksum mismatch"))).toBe(true);
    for (const [source, name, artifact] of [
      [ci, "package-consumers", "package-candidate"],
      [release, "consumers", "${{ inputs.channel }}-release-candidate"],
    ] as const) {
      expect(job(source, name).uses).toBe(
        "./.github/workflows/package-consumers.yml",
      );
      expect(job(source, name).with?.artifact_name).toBe(artifact);
      expect(job(source, name).with?.ref).toBeUndefined();
    }
  });
  test("publishing uses the qualified archive without rebuilding", async () => {
    expect(job(release, "validate").strategy).toBeUndefined();
    expect(job(release, "validate")).toMatchObject({
      "runs-on": "ubuntu-24.04",
    });
    expect(JSON.parse(job(release, "consumers").with!.matrix!)).toEqual({
      include: [
        {
          platform: { os: "ubuntu-24.04", platform: "linux", arch: "x64" },
          installer: "npm",
        },
      ],
    });
    const producer = job(release, "build").steps ?? [];
    expect(
      producer.filter((step) => step.run?.includes("pack-npm.ts root")),
    ).toHaveLength(1);
    const coverage = producer.findIndex((step) =>
      step.run?.includes("hk run coverage --all"),
    );
    expect(coverage).toBeGreaterThan(0);
    const gate = producer[coverage]!.run!;
    expect(gate).toContain(
      'if [[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]; then',
    );
    expect(gate).toContain("set -euo pipefail");
    expect(gate).toContain("hk run coverage --all --github-annotations\n");
    expect(producer[coverage]?.env?.CHECKED_SHA).toBe(
      "${{ inputs.library_checked_sha }}",
    );
    expect(gate).toContain('if [[ "$CHECKED_SHA" == "$GITHUB_SHA" ]]; then');
    expect(gate).toContain("bun run lean:measure");
    const historical = gate.split("else").at(-1)!;
    let position = -1;
    for (const command of [
      "hk run coverage --all --github-annotations --skip-step coverage",
      "bun run test:coverage",
      'git archive "$GITHUB_SHA" scripts/benchmark/ | tar -x -C "$controller"',
      'ln -s "$GITHUB_WORKSPACE/src" "$controller/src"',
      'ln -s "$GITHUB_WORKSPACE/node_modules" "$controller/node_modules"',
      'bun "$controller/scripts/benchmark/benchmark-lean-surface.ts"',
    ]) {
      const next = historical.indexOf(command);
      expect(next).toBeGreaterThan(position);
      position = next;
    }
    expect(coverage).toBeLessThan(
      producer.findIndex((step) => step.run?.includes("context.ts apply")),
    );
    expect(coverage).toBeLessThan(
      producer.findIndex((step) => step.run?.includes("pack-npm.ts root")),
    );
    expect(
      await Bun.file(new URL("../../hk.pkl", import.meta.url)).text(),
    ).toContain("AST_MCP_SKIP_PACKAGE_SMOKE=1");
    expect(
      producer.find((s) => s.uses?.startsWith("actions/upload-artifact@"))?.with
        ?.name,
    ).toBe("${{ inputs.channel }}-release-candidate");
    expect(job(release, "publish").permissions).toEqual({
      contents: "read",
      "id-token": "write",
    });
    const steps = job(release, "publish").steps ?? [];
    expect(
      steps.some((s) => s.run === "npm install --global 'npm@~12.2.3'"),
    ).toBe(true);
    expect(
      steps.find((s) => s.uses?.startsWith("actions/download-artifact@"))?.with
        ?.name,
    ).toBe("${{ inputs.channel }}-release-candidate");
    const publish = steps.find(
      (s) => s.name === "Publish and verify the qualified npm archives",
    )?.run;
    expect(publish).toContain("scripts/release/publish-npm.ts");
    expect(publish).not.toContain("npm publish");
    expect(
      steps.some((s) =>
        /bun ci|bun run|bun pm pack|npm pack/.test(s.run ?? ""),
      ),
    ).toBe(false);
    const node = steps.find((s) => s.uses?.startsWith("actions/setup-node@"));
    expect(node?.with?.["node-version"]).toBe(26);
    expect(node?.with?.["registry-url"]).toBeUndefined();
    expect(steps.some((s) => s.env?.NODE_AUTH_TOKEN !== undefined)).toBe(false);
  });
  test("external workflow and composite action references use major tags", async () => {
    const root = join(import.meta.dir, "../../.github");
    const files = [
      ...new Bun.Glob("workflows/*.{yml,yaml}").scanSync({ cwd: root }),
      ...new Bun.Glob("actions/**/action.{yml,yaml}").scanSync({ cwd: root }),
    ];
    expect(
      files.some((file) => file.replaceAll("\\", "/") === "workflows/ci.yml"),
    ).toBe(true);
    expect(files.some((file) => file.startsWith("actions"))).toBe(true);
    for (const file of files) {
      const source = Bun.YAML.parse(await Bun.file(join(root, file)).text()) as
        | Workflow
        | { runs: { steps?: Step[] } };
      const entries =
        "jobs" in source
          ? Object.values(source.jobs).flatMap((job) => [
              job,
              ...(job.steps ?? []),
            ])
          : (source.runs.steps ?? []);
      for (const { uses } of entries) {
        if (uses === undefined || uses.startsWith("docker://")) continue;
        if (uses.startsWith("./")) {
          expect(uses, file).toMatch(
            /^\.\/\.github\/(?:actions\/[\w/-]+|workflows\/[\w.-]+\.ya?ml)$/u,
          );
          continue;
        }
        // NVIDIA documents @stable on its *-stable.yml entry points as the
        // reviewed-release channel; the inner workflow and image are pinned
        // by digest upstream, so the moving ref cannot drift unreviewed.
        if (
          uses ===
            "NVIDIA/SkillEvaluator/.github/workflows/skill-checks-stable.yml@stable" ||
          uses ===
            "NVIDIA/SkillEvaluator/.github/workflows/comment-skill-checks-stable.yml@stable"
        )
          continue;
        expect(uses, file).toMatch(
          /^[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*(?:@v(?:0|[1-9]\d*)|@[0-9a-f]{40})$/u,
        );
      }
    }
  });
});

function publisherCommands(source: string) {
  const matches: string[] = [];
  for (const segment of source.split(/[\r\n;&|]/u)) {
    const words = segment.split(/[ \t"'()`]+/u).filter(Boolean);
    for (const [index, word] of words.entries()) {
      if (word.endsWith("publish-npm.ts")) {
        matches.push("publish-npm.ts");
        continue;
      }
      if (
        !/\b(?:npm|bun|pnpm|yarn|changeset)$/u.test(word) &&
        !word.endsWith("@changesets/cli/bin.js")
      )
        continue;
      let next = index + 1;
      while (words[next]?.startsWith("-")) {
        const flag = words[next++]!;
        const value = words[next];
        if (
          !flag.includes("=") &&
          value &&
          !value.startsWith("-") &&
          value !== "publish"
        )
          next++;
      }
      if (words[next] === "publish") matches.push(word + " publish");
    }
  }
  return matches;
}

test("publisher detection distinguishes long option lists from other commands", () => {
  const flags = "--flag ".repeat(10000);
  expect(publisherCommands("npm " + flags + "install")).toEqual([]);
  expect(publisherCommands("npm " + flags + "publish")).toEqual([
    "npm publish",
  ]);
});

test.each([
  'run: "npm publish"',
  "/usr/bin/npm publish",
  "(npm publish)",
  'bun "scripts/release/publish-npm.ts"',
  "npm publish --access public",
  "npm --registry https://registry.npmjs.org publish",
  "npm --registry=https://registry.npmjs.org --provenance publish",
  "bun run build && bun publish",
  "bun run changeset publish",
  "bun node_modules/@changesets/cli/bin.js publish",
  "bun scripts/release/publish-npm.ts",
])("detects indirect publication through a package script: %s", (command) => {
  expect(publisherCommands(command)).toHaveLength(1);
});

test("only the shared release workflow publishes packages and no former integration remains", async () => {
  const root = join(import.meta.dir, "../..");
  for (const name of [
    "release-please-config.json",
    ".release-please-manifest.json",
  ])
    expect(await Bun.file(join(root, name)).exists()).toBe(false);
  expect(job(ci, "changes").outputs).not.toHaveProperty("release");
  const publishers: string[] = [];
  for (const pattern of [
    "package.json",
    "website/package.json",
    "bun.lock",
    ".github/workflows/*.{yml,yaml}",
    ".github/actions/**/action.{yml,yaml}",
    "scripts/release/**/*.ts",
  ]) {
    for (const file of new Bun.Glob(pattern).scanSync({ cwd: root })) {
      const source = await Bun.file(join(root, file)).text();
      expect(source, file).not.toMatch(
        /release[-_ ]?please|recovery_tag|\[skip release\]/i,
      );
      if (file.endsWith("package.json")) {
        const { scripts } = JSON.parse(source) as {
          scripts: Record<string, string>;
        };
        for (const [name, command] of Object.entries(scripts))
          expect(publisherCommands(command), `${file}:${name}`).toEqual([]);
      }
      if (!file.startsWith(".github")) continue;
      for (const match of publisherCommands(source))
        publishers.push(file.replaceAll("\\", "/") + ":" + match);
    }
  }
  expect(publishers).toEqual([".github/workflows/release.yml:publish-npm.ts"]);
});
