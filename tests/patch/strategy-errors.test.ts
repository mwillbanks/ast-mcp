import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Worker } from "node:worker_threads";

import type { PatchStrategyContext } from "../../src/patch/strategy";
import {
  aiderBlockStrategy,
  inlineAiderBlockStrategy,
} from "../../src/patch/strategy/aiderBlock";
import { astStrategy } from "../../src/patch/strategy/ast";
import { PatchPreparationPool } from "../../src/patch/strategy/worker-client";
import { projectRemoteFailure } from "../../src/runtime/telemetry";
import { createMockTime } from "../support/mock-time";

function context(
  original: string,
  astRules: PatchStrategyContext["astRules"],
  language = "typescript",
): PatchStrategyContext {
  return {
    aiderBlocks: [],
    astRules,
    capabilities: {
      effective: {
        aiderMatchers: [
          "exact",
          "whitespace",
          "relative-indentation",
          "diff-match-patch",
        ],
        patch: ["ast", "aider_block"],
        read: ["ast", "text"],
      },
      filePath: "/workspace/value.ts",
      generation: 1,
      intrinsic: {
        patch: ["ast", "aider_block"],
        read: ["ast", "text"],
        search: ["ast"],
      },
      kind: "source",
      language,
      parseErrorCount: 0,
      parseStatus: "parseable",
      size: original.length,
    },
    filePath: "/workspace/value.ts",
    language,
    mode: 0o644,
    original,
  };
}

test("AST strategy returns structured match-count diagnostics", async () => {
  await expect(
    astStrategy.prepare(
      context("export const value = 1;\n", [
        {
          expectedMatches: 2,
          fix: "export const value = 2",
          pattern: "export const value = 1",
        },
      ]),
    ),
  ).rejects.toMatchObject({
    code: "ast_match_count",
    details: { expected: 2, matches: 1 },
    retryable: true,
    suggestedNextCall: "run",
  });
});

test("AST strategy rejects overlapping structural matches", async () => {
  await expect(
    astStrategy.prepare(
      context("foo(foo(1));\n", [
        {
          expectedMatches: 2,
          fix: "bar($A)",
          pattern: "foo($A)",
        },
      ]),
    ),
  ).rejects.toMatchObject({
    code: "ast_rewrite_overlap",
    retryable: true,
    suggestedNextCall: "run",
  });
});

test("AST strategy maps parser failures to preview diagnostics", async () => {
  await expect(
    astStrategy.prepare(
      context(
        "value\n",
        [{ fix: "next", pattern: "value" }],
        "unsupported-language",
      ),
    ),
  ).rejects.toMatchObject({
    code: "ast_preview_error",
    retryable: true,
    suggestedNextCall: "run",
  });
});

test("Aider workers retain typed failures and recovery details", async () => {
  createMockTime();
  const input = context("alpha alpha", []);
  input.aiderBlocks = [{ search: "zzzzzzzzzzzzzzzz", replace: "beta" }];
  await expect(aiderBlockStrategy.prepare(input)).rejects.toMatchObject({
    code: "aider_no_match",
    details: { stage: "worker", operation: 1 },
    retryable: true,
    suggestedNextCall: "file_read",
  });
  input.aiderBlocks = [{ search: "alpha", replace: "beta" }];
  await expect(aiderBlockStrategy.prepare(input)).rejects.toMatchObject({
    code: "aider_ambiguous",
    details: { stage: "worker", matches: 2 },
  });
});

test("unexpected matcher exceptions do not become no-match failures", async () => {
  const fault = new Error("multiple unexpected faults");
  const input = context("alpha", []);
  input.aiderBlocks = [
    {
      search: "alpha",
      get replace(): string {
        throw fault;
      },
    },
  ];
  await expect(inlineAiderBlockStrategy.prepare(input)).rejects.toBe(fault);
  expect(fault).not.toHaveProperty("code");
});

test.each(["error", "startup", "exit"] as const)(
  "worker %s preserves original evidence without client helper frames",
  async (event) => {
    createMockTime();
    const cause = new RangeError("private-worker-failure");
    cause.stack =
      "RangeError\n at private (" +
      import.meta.resolveSync("../../src/patch/strategy/worker.ts") +
      ":42:5)";
    const worker = Object.assign(new EventEmitter(), {
      postMessage() {
        if (event === "error") worker.emit("error", cause);
        else worker.emit("exit", 7);
      },
      unref() {},
      async terminate() {
        return 0;
      },
    });
    const pool = new PatchPreparationPool({
      workerFactory() {
        if (event === "startup") throw cause;
        return worker as unknown as Worker;
      },
    });
    const error = await pool
      .prepare("aider_block", context("alpha", []))
      .catch((failure: unknown) => failure);
    const projected = projectRemoteFailure(error, {});
    const exit = event === "exit";
    expect(projected).toMatchObject({
      site_id: "patch.worker",
      stage: "worker",
      reason:
        event === "startup" ? "patch_worker_start" : "patch_worker_" + event,
      frame_status: exit ? "absent" : "present",
      $exception_list: [
        {
          type: exit ? "Error" : "RangeError",
          stacktrace: {
            frames: exit
              ? []
              : [
                  {
                    filename: "ast-mcp/src/patch/strategy/worker.ts",
                    lineno: 42,
                    colno: 5,
                  },
                ],
          },
        },
      ],
    });
    if (!exit) expect((error as Error).cause).toBe(cause);
    expect(JSON.stringify(projected)).not.toContain("private");
  },
);

test("uncoded worker faults remain distinct from matcher rejections", async () => {
  createMockTime();
  const worker = Object.assign(new EventEmitter(), {
    postMessage() {
      worker.emit("message", {
        ok: false,
        error: {
          message: "unknown",
          name: "TypeError",
          details: { stage: "commit" },
          stack:
            "TypeError\n at private (/outside/src/patch/strategy/worker.ts:3:2)",
          cause: {
            name: "RangeError",
            stack:
              "RangeError\n at private (" +
              Bun.pathToFileURL(
                import.meta.resolveSync("../../src/patch/strategy/worker.ts"),
              ).href +
              ":23:4)",
          },
        },
      });
    },
    unref() {},
    async terminate() {
      return 0;
    },
  });
  const pool = new PatchPreparationPool({
    workerFactory: () => worker as unknown as Worker,
  });
  const error = await pool
    .prepare("aider_block", context("alpha", []))
    .catch((failure: unknown) => failure);
  expect(projectRemoteFailure(error, {})).toMatchObject({
    site_id: "patch.worker",
    stage: "worker",
    frame_status: "present",
    $exception_list: [
      {
        type: "RangeError",
        stacktrace: {
          frames: [
            {
              filename: "ast-mcp/src/patch/strategy/worker.ts",
              lineno: 23,
              colno: 4,
            },
          ],
        },
      },
    ],
  });
  expect(error).toMatchObject({
    name: "TypeError",
    code: "patch_worker_error",
    details: { stage: "worker" },
    retryable: false,
  });
});

test("cancellation between blocks prevents publishing a prepared patch", async () => {
  const controller = new AbortController();
  const input = context("old", []);
  input.signal = controller.signal;
  input.aiderBlocks = [
    { search: "old", replace: "new" },
    {
      get search() {
        controller.abort();
        return "new";
      },
      replace: "done",
    },
  ];
  let commits = 0;
  await expect(
    inlineAiderBlockStrategy.prepare(input).then(() => commits++),
  ).rejects.toMatchObject({ code: "aborted" });
  expect(commits).toBe(0);
});
