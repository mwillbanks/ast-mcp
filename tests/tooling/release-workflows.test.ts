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
    const build = job(standalone, "build");
    const native = job(standalone, "compile");
    expect(build.needs).toBe("compile");
    const compile = native.steps?.find((step) =>
      step.name?.startsWith("Compile trimmed AOT executable"),
    )?.run;
    expect(compile).toContain('--target "$target"');
    expect(compile).toContain("ast-mcp-aot");
    expect(compile).toContain("oven/bun:");
    expect(compile).toContain('Bun.CryptoHasher("sha256")');
    expect(native.strategy).toEqual(job(standalone, "qualify").strategy);
    expect(
      native.steps?.find((step) =>
        step.uses?.startsWith("actions/upload-artifact@"),
      )?.with?.name,
    ).toBe("standalone-bun-${{ matrix.target }}");
    expect(
      build.steps?.find((step) =>
        step.uses?.startsWith("actions/download-artifact@"),
      )?.with?.pattern,
    ).toBe("standalone-bun-*");
    const qualify = job(standalone, "qualify");
    expect(qualify.needs).toBe("build");
    const matrix = qualify.strategy?.matrix;
    expect(
      typeof matrix === "object" &&
        matrix.include?.map(({ target }) => target).sort(),
    ).toEqual(targets);
    expect(
      qualify.steps
        ?.filter((step) => step.run?.includes("qualify-standalone.ts"))
        .map(({ run }) => run?.includes("--compiled-only --with-pm")),
    ).toEqual([true, true]);

    const upload = build.steps?.find((step) =>
      step.uses?.startsWith("actions/upload-artifact@"),
    );
    const qualified = qualify.steps?.find((step) =>
      step.uses?.startsWith("actions/download-artifact@"),
    );
    const publication = job(release, "publish-standalone");
    const published = publication.steps?.find((step) =>
      step.uses?.startsWith("actions/download-artifact@"),
    );
    expect([
      upload?.with?.name,
      qualified?.with?.name,
      published?.with?.name,
    ]).toEqual(Array(3).fill("standalone-release-matrix"));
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
      "publish-standalone",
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
    expect(job(release, "publish-notes").needs).toEqual([
      "release",
      "publish-standalone",
      "benchmarks",
    ]);
  });

  test("attaches only complete qualified assets to the tagged release", () => {
    expect(job(release, "standalone")).toMatchObject({
      needs: ["release", "build"],
      uses: "./.github/workflows/standalone.yml",
      with: {
        ref: "${{ needs.release.outputs.candidate_sha }}",
        package_artifact_name: "release-candidate",
        native_npm: "${{ needs.build.outputs.native_npm == 'true' }}",
      },
    });
    const publication = job(release, "publish-standalone");
    expect(publication.needs).toEqual([
      "release",
      "validate",
      "build",
      "consumers",
      "standalone",
      "benchmarks",
    ]);
    expect(publication.permissions).toEqual({ contents: "write" });
    const attach = publication.steps?.find(
      (step) =>
        step.name === "Attach qualified assets and promote the gated draft",
    );
    expect(attach?.run).toContain("release-candidate.ts attach");
    expect(attach?.run).toContain(
      "release-candidate.ts promote standalone-matrix release-benchmarks/release-benchmarks.json package-artifact/ast-mcp.tgz",
    );
    expect(attach?.env?.CANDIDATE_SHA).toBe(
      "${{ needs.release.outputs.candidate_sha }}",
    );
    expect(attach?.env?.RELEASE_ID).toBe(
      "${{ needs.release.outputs.release_id }}",
    );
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
    selected["package-consumers"]!.result = "skipped";
    selected["package-native"]!.result = "skipped";
    const partial = await execute(selected);
    expect(partial.failures).toEqual([]);
    expect(partial.summaries).toEqual([
      "Affected scope completed. Full exact-head acceptance remains required before merge/release.",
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
  test("dispatch requires exact commit and forces every cohort", () => {
    expect(ci.on.workflow_dispatch).toEqual({
      inputs: {
        expected_sha: {
          description: "Exact release PR commit to validate",
          required: false,
          type: "string",
        },
        recovery_tag: {
          description: "Draft or published release tag to qualify and publish",
          required: false,
          type: "string",
        },
      },
    });
    const changes = job(ci, "changes");
    for (const cohort of ["package", "release", "templates", "website"])
      expect(changes.outputs?.[cohort]).toContain(
        "github.event_name == 'workflow_dispatch' && 'true'",
      );
    expect(
      changes.steps?.find((s) => s.uses?.startsWith("dorny/paths-filter@"))?.if,
    ).toBe("github.event_name != 'workflow_dispatch'");
    const verification = changes.steps?.find((s) => s.env?.EXPECTED_SHA);
    expect(verification?.if).toBe("github.event_name == 'workflow_dispatch'");
    expect(verification?.env?.EXPECTED_SHA).toBe("${{ inputs.expected_sha }}");
    expect(verification?.env?.RECOVERY_TAG).toBe("${{ inputs.recovery_tag }}");
    expect(verification?.run).toContain("git rev-parse HEAD");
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
    for (const [event, expected, recovery, ref, exitCode] of [
      [head, head, "", "refs/heads/main", 0],
      [other, head, "", "refs/heads/main", 1],
      [other, other, "", "refs/heads/main", 1],
      [head, "", "ast-mcp-v0.6.1", "refs/heads/main", 0],
      [head, "", "ast-mcp-v0.6.1", "refs/heads/other", 1],
      [head, "", "", "refs/heads/main", 1],
      [head, head, "ast-mcp-v0.6.1", "refs/heads/main", 1],
    ] as const) {
      const result = await $`bash -c ${verification.run}`
        .env({
          ...process.env,
          GITHUB_SHA: event,
          GITHUB_REF: ref,
          EXPECTED_SHA: expected,
          RECOVERY_TAG: recovery,
        })
        .quiet()
        .nothrow();
      expect(result.exitCode).toBe(exitCode);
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
  test("release can be suppressed on a main push without skipping qualification", () => {
    expect(job(ci, "release").if).toContain(
      "!contains(github.event.head_commit.message, '[skip release]')",
    );
    for (const name of ["package-static", "package-native", "ci-acceptance"]) {
      expect(job(ci, name).if).not.toContain("[skip release]");
    }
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
  test("release condition suppresses marked pushes and preserves recovery and qualification", () => {
    const expression = job(ci, "release").if!.replace(
      /needs\.([a-z]+(?:-[a-z]+)+)/g,
      'needs["$1"]',
    );
    const evaluate = new Function(
      "github",
      "inputs",
      "needs",
      "always",
      "contains",
      "return (" + expression.slice(3, -2) + ");",
    );
    const needs: Record<string, unknown> = Object.fromEntries(
      [
        "package-static",
        "package-consumers",
        "package-coverage",
        "package-platform-tests",
        "package-native",
        "ci-acceptance",
        "website",
      ].map((name) => [name, { result: "success" }]),
    );
    needs.changes = { outputs: { release: "true" } };
    const github = {
      ref: "refs/heads/main",
      event_name: "push",
      event: { head_commit: { message: "ci: improve diagnostics" } },
    };
    const inputs = { recovery_tag: "" };
    const check = () =>
      evaluate(
        github,
        inputs,
        needs,
        () => true,
        (text: string, value: string) =>
          text.toLowerCase().includes(value.toLowerCase()),
      );
    expect(check()).toBe(true);
    github.event.head_commit.message += " [skip release]";
    expect(check()).toBe(false);
    github.event_name = "workflow_dispatch";
    inputs.recovery_tag = "ast-mcp-v0.7.1";
    expect(check()).toBe(true);
    needs["package-native"] = { result: "failure" };
    expect(check()).toBe(false);
    needs["package-native"] = { result: "success" };
    github.event_name = "pull_request";
    expect(check()).toBe(false);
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
  test("release recovery uses the registered CI workflow", () => {
    expect(job(ci, "release").if).toContain("github.event_name == 'push'");
    expect(job(ci, "release").if).toContain("inputs.recovery_tag != ''");
    expect(job(ci, "release").if).toContain("github.ref == 'refs/heads/main'");
    expect(job(ci, "release").uses).toBe("./.github/workflows/release.yml");
    expect(job(ci, "release").with?.recovery_tag).toBe(
      "${{ inputs.recovery_tag }}",
    );
    expect(Object.keys(release.on)).toEqual(["workflow_call"]);
    expect(job(release, "validate").if).toContain(
      "needs.release.outputs.release_created == 'true'",
    );
    expect(job(release, "publish").if).toContain(
      "needs.release.outputs.release_created == 'true'",
    );
    expect(job(release, "publish").if).toContain(
      "needs.validate.result == 'success'",
    );
    for (const qualifier of ["consumers", "standalone", "publish-standalone"])
      expect(job(release, "publish").if).toContain(
        "needs." + qualifier + ".result == 'success'",
      );
    expect(job(ci, "release").if).toContain(
      "needs.package-consumers.result == 'success'",
    );
  });
  test("release resolution fixes the candidate identity before qualification", () => {
    const creator = job(release, "release");
    const resolve = creator.steps?.find(
      (step) => step.run === "bun scripts/release/release-candidate.ts resolve",
    );
    expect(resolve?.env?.RECOVERY_TAG).toBe("${{ inputs.recovery_tag }}");
    expect(resolve?.env?.CREATED_TAG).toBe(
      "${{ steps.release.outputs.tag_name }}",
    );
    expect(creator.outputs?.candidate_sha).toContain(
      "steps.candidate.outputs.candidate_sha",
    );
    expect(creator.outputs?.release_id).toContain(
      "steps.candidate.outputs.release_id",
    );
    expect(
      creator.steps?.some(
        (step) => step.run === 'test "$GITHUB_REF" = refs/heads/main',
      ),
    ).toBe(true);
  });
  test("qualifiers select the exact candidate from the trusted main checkout", async () => {
    const candidateAction = "./.github/actions/checkout-release-candidate";
    for (const [source, name, sha] of [
      [release, "validate", "${{ needs.release.outputs.candidate_sha }}"],
      [release, "build", "${{ needs.release.outputs.candidate_sha }}"],
      [release, "publish", "${{ needs.release.outputs.candidate_sha }}"],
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
      expect(steps[selection - 1]?.uses).toStartWith("actions/checkout@");
      expect(steps[selection - 1]?.with).toMatchObject({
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
        expect(steps[selection]?.if).toBe("inputs.ref != ''");
        expect(steps[selection - 1]?.if).toBe("inputs.ref != ''");
        expect(steps[selection - 2]).toMatchObject({
          if: "inputs.ref == ''",
          with: { ref: "${{ github.event.pull_request.head.sha }}" },
        });
      }
    }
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
  test("benchmarks gate every publication and preserve failure evidence", () => {
    const benchmark = job(release, "benchmarks");
    expect(benchmark.needs).toEqual([
      "release",
      "validate",
      "build",
      "consumers",
      "standalone",
    ]);
    expect(benchmark.permissions).toEqual({ contents: "read" });
    const measure = benchmark.steps?.find((step) =>
      step.run?.includes("release-candidate.ts benchmark"),
    );
    expect(measure?.env?.CANDIDATE_SHA).toBe(
      "${{ needs.release.outputs.candidate_sha }}",
    );
    expect(measure?.env?.RELEASE_DRAFT).toBe(
      "${{ needs.release.outputs.draft }}",
    );
    expect(job(release, "release").outputs?.draft).toBe(
      "${{ steps.candidate.outputs.draft }}",
    );
    expect(
      benchmark.steps?.find((step) =>
        step.uses?.startsWith("actions/upload-artifact@"),
      )?.if,
    ).toBe("always()");
    const failure = benchmark.steps?.find((step) =>
      step.run?.includes("Release benchmark gate failed"),
    );
    expect(failure?.if).toBe("failure()");
    expect(failure?.run).toContain("$GITHUB_STEP_SUMMARY");
    expect(failure?.run).toContain("release-benchmark-evidence");
    expect(benchmark.steps?.at(-1)).toBe(failure);
    for (const name of ["publish-standalone", "publish", "publish-notes"])
      expect(job(release, name).needs).toContain("benchmarks");
    expect(job(release, "publish").if).toContain(
      "needs.benchmarks.result == 'success'",
    );
    expect(job(release, "publish-notes").if).toContain(
      "needs.benchmarks.result == 'success'",
    );
    expect(job(release, "publish-notes").if).toContain(
      "needs.publish-standalone.result == 'success'",
    );
    expect(
      job(release, "publish-notes").steps?.find((step) =>
        step.run?.includes("release-candidate.ts notes"),
      ),
    ).toBeDefined();
  });
  test("only release dispatch and documentation refresh grant actions write", () => {
    expect(release.permissions).toEqual({});
    expect(
      Object.entries(release.jobs)
        .filter(([, value]) => value.permissions?.actions === "write")
        .map(([name]) => name),
    ).toEqual(["dispatch-ci", "publish-notes"]);
    expect(job(release, "dispatch-ci").permissions).toEqual({
      "pull-requests": "read",
      actions: "write",
    });
    expect(job(release, "dispatch-ci").if).toContain(
      "needs.release.outputs.prs_created == 'true'",
    );
    expect(job(ci, "release").permissions?.actions).toBe("write");
    expect(ci.permissions?.actions).toBeUndefined();
  });
  test("pending drafts prevent Release Please from preparing another version", () => {
    const steps = job(release, "release").steps ?? [];
    const actions = steps.filter((step) =>
      step.uses?.startsWith("googleapis/release-please-action@"),
    );
    expect(actions).toHaveLength(1);
    expect(actions[0]?.with?.["skip-github-pull-request"]).toBe(true);
    const generate = steps.find(
      (step) => step.run === "bun scripts/release/create-release-pr.ts",
    );
    expect(generate?.id).toBe("release-pr");
    expect(generate?.if).toContain(
      "steps.candidate.outputs.release_created != 'true'",
    );
    expect(generate?.if).toContain(
      "steps.candidate.outputs.pending_draft != 'true'",
    );
    expect(generate?.env?.RELEASE_PLEASE_TOKEN).toBe(
      "${{ secrets.RELEASE_PLEASE_TOKEN }}",
    );
    expect(job(release, "release").outputs?.prs_created).toContain(
      "steps.release-pr.outputs.prs_created",
    );
  });
  test("managed recovery requalifies the original package and matrix archives", () => {
    const restore = job(release, "build").steps?.find((step) =>
      step.run?.includes("release-candidate.ts restore-root"),
    );
    expect(restore?.if).toBe(
      "needs.release.outputs.published_recovery == 'true'",
    );
    const restoreMatrix = job(standalone, "build").steps?.find((step) =>
      step.run?.includes("release-candidate.ts restore-matrix"),
    );
    expect(restoreMatrix?.if).toBe("inputs.recovery_tag != ''");
    expect(job(standalone, "compile").if).toContain(
      "inputs.recovery_tag == ''",
    );
    expect(job(release, "standalone").with?.recovery_tag).toContain(
      "needs.release.outputs.published_recovery == 'true'",
    );
  });
  test("creator uses a workflow-scoped token and passes PR metadata", () => {
    expect(release.on.workflow_call).toEqual({
      inputs: {
        recovery_tag: {
          description: "Draft or published release tag to qualify and publish",
          required: false,
          type: "string",
        },
      },
      secrets: { RELEASE_PLEASE_TOKEN: { required: true } },
    });
    expect(job(ci, "release").secrets).toEqual({
      RELEASE_PLEASE_TOKEN: "${{ secrets.RELEASE_PLEASE_TOKEN }}",
    });
    const creator = job(release, "release");
    expect(
      creator.steps?.find((s) =>
        s.uses?.startsWith("googleapis/release-please-action@"),
      )?.with?.token,
    ).toBe("${{ secrets.RELEASE_PLEASE_TOKEN }}");
    expect(creator.outputs?.prs).toBe("${{ steps.release-pr.outputs.prs }}");
    const dispatch = job(release, "dispatch-ci").steps?.find(
      (s) => s.run === "bun scripts/release/dispatch-release-ci.ts",
    );
    expect(dispatch?.env?.RELEASE_PRS).toBe("${{ needs.release.outputs.prs }}");
    expect(dispatch?.env?.GITHUB_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
    const steps = job(release, "dispatch-ci").steps ?? [];
    const checkout = steps.findIndex((s) =>
      s.uses?.startsWith("actions/checkout@"),
    );
    const normalize = steps.indexOf(dispatch!);
    expect(checkout).toBeGreaterThanOrEqual(0);
    expect(normalize).toBeGreaterThan(checkout);
    expect(steps[checkout]?.with?.["persist-credentials"]).toBe(false);
    expect(steps[checkout]?.with?.ref).toBeUndefined();
    expect(steps.some((s) => /git push|git checkout/.test(s.run ?? ""))).toBe(
      false,
    );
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
    expect(job(release, "consumers").with?.matrix).toBeUndefined();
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
      [release, "consumers", "release-candidate"],
    ] as const) {
      expect(job(source, name).uses).toBe(
        "./.github/workflows/package-consumers.yml",
      );
      expect(job(source, name).with?.artifact_name).toBe(artifact);
      expect(job(source, name).with?.ref).toBeUndefined();
    }
  });
  test("publishing uses the qualified archive without rebuilding", async () => {
    const matrix = job(release, "validate").strategy?.matrix;
    if (!matrix || typeof matrix === "string")
      throw new Error(
        "Release validation requires an explicit platform matrix",
      );
    expect(matrix.os).toEqual([
      "ubuntu-24.04",
      "ubuntu-24.04-arm",
      "macos-15",
      "windows-2025",
    ]);

    const producer = job(release, "build").steps ?? [];
    expect(producer.filter((s) => s.run?.includes("bun pm pack")).length).toBe(
      1,
    );
    const hkStep = producer.find((s) => s.uses?.startsWith("jdx/hk-action@"));
    expect(hkStep?.with?.command).toBe("check");
    expect(hkStep?.with?.files).toBe("all");
    expect(hkStep?.with?.["fail-on-error"]).toBe(true);
    expect(
      await Bun.file(new URL("../../hk.pkl", import.meta.url)).text(),
    ).toContain("AST_MCP_SKIP_PACKAGE_SMOKE=1");
    expect(
      producer.find((s) => s.uses?.startsWith("actions/upload-artifact@"))?.with
        ?.name,
    ).toBe("release-candidate");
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
    ).toBe("release-candidate");
    const publish = steps.find(
      (s) => s.name === "Publish and verify the qualified npm archives",
    )?.run;
    expect(publish).toContain("scripts/release/publish-npm.ts");
    const legacy = publish?.split("\nelse\n")[1];
    expect(legacy).toContain(
      'test "$digest" = "$(cat package-artifact/ast-mcp.tgz.sha256)"',
    );
    expect(legacy).toContain(
      "npm publish ./package-artifact/ast-mcp.tgz --access public --provenance --ignore-scripts",
    );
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
test("Release Please preserves identity with professional copy", async () => {
  const config = await Bun.file(
    new URL("../../release-please-config.json", import.meta.url),
  ).json();
  const root = config.packages["."];
  expect(root["release-type"]).toBe("node");
  expect(root["pull-request-title-pattern"]).toBe(
    "chore: release ast-mcp ${version}",
  );
  expect(root["pull-request-header"]).toBe("🚀 Release candidate");
  expect(root["pull-request-footer"]).toContain("📦");
  expect(JSON.stringify(root)).not.toMatch(/beep|boop/i);
  expect(
    root["changelog-sections"].map((s: { type: string }) => s.type),
  ).toEqual([
    "feat",
    "fix",
    "perf",
    "refactor",
    "build",
    "chore",
    "ci",
    "docs",
    "test",
  ]);
  expect(
    await Bun.file(
      new URL("../../.release-please-manifest.json", import.meta.url),
    ).json(),
  ).toHaveProperty(["."]);
});
