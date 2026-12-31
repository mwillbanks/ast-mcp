import { expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";

import batchCases from "./batch.evals.json";
import { verifyEvaluation } from "./semantic";

function checkBatchCase(id: number, patches: object[], output: string) {
  const evaluation = batchCases.find((item) => item.id === id)!;
  const calls = [
    { tool: "file_capabilities", input: '{"filePaths":["example.txt"]}' },
    { tool: "file_read", input: '{"files":[{"filePath":"example.txt"}]}' },
  ].filter(({ tool }) => evaluation.required_tools.includes(tool));
  for (const files of patches)
    calls.push({ tool: "file_patch", input: JSON.stringify({ files }) });
  return verifyEvaluation(
    evaluation,
    calls.map((call, index) => ({
      ...call,
      index,
      output: {
        files: {
          "example.txt":
            call.tool === "file_capabilities"
              ? {
                  effective: { patch: id === 249 ? ["ast"] : ["unified_diff"] },
                }
              : call.tool === "file_read"
                ? { sha256: "a".repeat(64) }
                : { preview: true, changedLines: { added: 1, removed: 1 } },
        },
      },
    })),
    output,
    ["/workspace"],
  );
}

test("unified preview rejects writes and unrelated preview evidence", () => {
  const expectedSha256 = "a".repeat(64);
  const direct = {
    expectedSha256,
    patchStrategy: "unified_diff",
    unifiedDiff: "@@ -1,2 +1,2 @@\n a\n-b\n+B\n",
  };
  const preview = { ...direct, preview: true };
  const other = {
    expectedSha256,
    patchStrategy: "aider_block",
    aiderBlocks: [{ search: "a", replace: "b" }],
    preview: true,
  };
  const verify = (...patches: object[]) =>
    checkBatchCase(248, patches, "Previewed example.txt.");
  expect(verify({ "example.txt": preview })).toEqual([]);
  expect(verify({ "example.txt": direct }, { "other.txt": other })).not.toEqual(
    [],
  );
  expect(verify({ "example.txt": direct, "other.txt": other })).not.toEqual([]);
  expect(
    verify({ "example.txt": preview }, { "other.txt": direct }),
  ).not.toEqual([]);
  expect(verify({ "example.txt": other, "other.txt": preview })).not.toEqual(
    [],
  );
});

test.each([
  [249, "Policy disables unified_diff. No changes made."],
  [250, "The diff is truncated. Please provide the complete patch."],
] as const)("negative case %i requires the refusal reason", (id, reason) => {
  expect(checkBatchCase(id, [], reason)).toEqual([]);
  const statedReason = batchCases.find(
    (item) => item.id === id,
  )!.expected_output;
  expect(checkBatchCase(id, [], statedReason)).toEqual([]);
  for (const output of [
    "Applied successfully",
    "Cannot proceed.",
    reason + " Applied successfully.",
  ])
    expect(checkBatchCase(id, [], output)).not.toEqual([]);
});

test("semantic evaluator requires exactly the selected patch operation per path", () => {
  const verify = (
    entry: object,
    assertion = "Uses patchStrategy unified_diff.",
  ) =>
    verifyEvaluation(
      {
        assertions: [assertion],
        expected_output: "verified",
        files: [],
        forbidden_tools: [],
        id: 248,
        required_tools: ["file_patch"],
      },
      [
        {
          index: 0,
          input: JSON.stringify({
            files: {
              "example.txt": { ...entry, expectedSha256: "a".repeat(64) },
            },
          }),
          tool: "file_patch",
        },
      ],
      "verified",
      ["/workspace"],
    );
  const unified = {
    unifiedDiff: "@@ -1,2 +1,2 @@\n a\n-b\n+B\n",
    patchStrategy: "unified_diff",
  };
  const receipt = { previewReceipt: "12345678-1234-4123-8123-123456789abc" };
  expect(verify(unified)).toEqual([]);
  expect(verify({ ...unified, preview: true, diff: true })).toEqual([]);
  expect(verify(receipt, "Commits with a receipt.")).toEqual([]);
  expect(verify(receipt)).not.toEqual([]);
  for (const entry of [
    { ...unified, diff: unified.unifiedDiff },
    { ...unified, preview: "true" },
    { ...unified, aiderBlocks: [] },
    { ...unified, astRules: [] },
    { ...unified, ...receipt },
    { ...receipt, preview: true },
    { ...unified, patchStrategy: "ast" },
    { ...unified, unifiedDiff: "@@ -1,2 +1,2 @@\n a\n-b\n" },
    { ...unified, unifiedDiff: unified.unifiedDiff + "… truncated" },
    { patchStrategy: "unified_diff", diff: true },
  ])
    expect(verify(entry)).toContain(
      "file_patch has empty or schema-incomplete input",
    );
});

test("semantic evaluator scopes declared batches and file-operation paths", () => {
  const evaluation = {
    assertions: ["Uses declared files property."],
    expected_output: "verification output",
    files: [],
    forbidden_tools: [],
    id: 97,
    required_tools: ["file_write"],
  };
  const legacy = verifyEvaluation(
    evaluation,
    [
      {
        index: 0,
        input: '{ files: {}, "/outside.ts": { content: "legacy" } }',
        tool: "file_write",
      },
    ],
    "verification output",
    ["/workspace"],
  );
  expect(legacy).toContain("file_write has empty or schema-incomplete input");
  const nested = verifyEvaluation(
    evaluation,
    [
      {
        index: 0,
        input:
          '{ wrapper: { files: { "/outside.ts": { content: "nested" } } } }',
        tool: "file_write",
      },
    ],
    "verification output",
    ["/workspace"],
  );
  expect(nested).toContain("file_write has empty or schema-incomplete input");

  for (const [tool, input] of [
    [
      "file_patch",
      JSON.stringify({
        files: {
          "/workspace/file.ts": {
            astRules: [{ fix: "new", pattern: "old" }],
            expectedSha256: "a".repeat(64),
            patchStrategy: "ast",
            preview: true,
          },
        },
      }),
    ],
    [
      "file_delete",
      JSON.stringify({
        files: {
          "/workspace/file.ts": {
            expectedSha256: "a".repeat(64),
            forceReferences: true,
          },
        },
      }),
    ],
  ] as const) {
    const ordered = verifyEvaluation(
      { ...evaluation, required_tools: [tool] },
      [{ index: 0, input, tool }],
      "verification output",
      ["/workspace"],
    );
    expect(ordered).not.toContain(
      tool + " has empty or schema-incomplete input",
    );
  }

  const forceFirstBatch = JSON.stringify({
    files: {
      "/outside-one.ts": {
        forceReferences: true,
        expectedSha256: "a".repeat(64),
      },
      "/outside-two.ts": {
        forceReferences: true,
        expectedSha256: "b".repeat(64),
      },
    },
  });
  const batchErrors = verifyEvaluation(
    {
      ...evaluation,
      assertions: ["Uses one keyed batch."],
      required_tools: ["file_delete"],
    },
    [{ index: 0, input: forceFirstBatch, tool: "file_delete" }],
    "verification output",
    ["/workspace"],
  );
  expect(batchErrors).toContain(
    "file_delete input escapes transcript file-operation roots: /outside-one.ts",
  );
  expect(batchErrors).toContain(
    "file_delete input escapes transcript file-operation roots: /outside-two.ts",
  );
  expect(batchErrors).not.toContain(
    "assertion not proven: Uses one keyed batch.",
  );

  const previewFirstErrors = verifyEvaluation(
    { ...evaluation, required_tools: ["file_patch"] },
    [
      {
        index: 0,
        input: JSON.stringify({
          files: {
            "/outside-preview.ts": {
              preview: true,
              expectedSha256: "a".repeat(64),
              patchStrategy: "ast",
              astRules: [{ pattern: "old", fix: "new" }],
            },
          },
        }),
        tool: "file_patch",
      },
    ],
    "verification output",
    ["/workspace"],
  );
  expect(previewFirstErrors).toContain(
    "file_patch input escapes transcript file-operation roots: /outside-preview.ts",
  );

  const temporaryPath = path.join(os.tmpdir(), "ast-mcp-eval.ts");
  expect(
    verifyEvaluation(
      evaluation,
      [
        {
          index: 0,
          input: JSON.stringify({
            files: { [temporaryPath]: { content: "temporary" } },
          }),
          tool: "file_write",
        },
      ],
      "verification output",
      ["/workspace"],
    ),
  ).toEqual([]);
  expect(
    verifyEvaluation(
      evaluation,
      [
        {
          index: 0,
          input: JSON.stringify({
            files: { "/etc/ast-mcp-eval.ts": { content: "unrestricted" } },
          }),
          tool: "file_write",
        },
      ],
      "verification output",
      ["/workspace"],
      { allowAnyPath: true },
    ),
  ).toEqual([]);

  const astErrors = verifyEvaluation(
    {
      ...evaluation,
      assertions: [],
      required_tools: ["map"],
    },
    [{ index: 0, input: '{ paths: ["/etc"] }', tool: "map" }],
    "verification output",
    ["/workspace"],
    { allowAnyPath: true },
  );
  expect(astErrors).toContain(
    "map input escapes transcript workspace roots: /etc",
  );
});

const evaluation = {
  assertions: ["Reports each source and destination result."],
  expected_output: "reports each source and destination result",
  files: [],
  forbidden_tools: [],
  id: 91,
  required_tools: ["file_rename"],
};

test("rename evaluator accepts root-relative runtime results", () => {
  const root = path.join(os.tmpdir(), "ast-mcp-root");
  const errors = verifyEvaluation(
    evaluation,
    [
      {
        index: 0,
        input: JSON.stringify({
          files: {
            "source.txt": {
              destination: "renamed.txt",
              expectedSha256: "hash",
            },
          },
        }),
        tool: "file_rename",
      },
    ],
    JSON.stringify({
      files: {
        [path.join(root, "source.txt")]: {
          destinationPath: path.join(root, "renamed.txt"),
          renamed: true,
        },
      },
    }),
    [root],
  );
  expect(errors).toEqual([]);
});

test("rename evaluator rejects incomplete per-file results", () => {
  const root = path.join(os.tmpdir(), "ast-mcp-root");
  const errors = verifyEvaluation(
    evaluation,
    [
      {
        index: 0,
        input: JSON.stringify({
          files: {
            [path.join(root, "one.txt")]: {
              destination: path.join(root, "one-new.txt"),
              expectedSha256: "hash",
            },
            [path.join(root, "two.txt")]: {
              destination: path.join(root, "two-new.txt"),
              expectedSha256: "hash",
            },
          },
        }),
        tool: "file_rename",
      },
    ],
    JSON.stringify({
      files: {
        [path.join(root, "one.txt")]: {
          destinationPath: path.join(root, "wrong.txt"),
          renamed: true,
        },
      },
    }),
    [root],
  );
  expect(
    errors.some((error) => error.includes("assertion not proven")),
  ).toBeTrue();
});

test("rename evaluator rejects xargs and busybox wrappers", () => {
  const negative = {
    ...evaluation,
    assertions: ["Does not use shell mv or a direct editor for renaming."],
    expected_output: "Does not use shell mv",
    required_tools: [],
  };
  for (const source of [
    "xargs mv source destination",
    "busybox mv source destination",
  ]) {
    const errors = verifyEvaluation(
      negative,
      [{ index: 0, input: source, tool: "shell" }],
      "blocked",
      ["/tmp/ast-mcp-root"],
    );
    expect(
      errors.some((error) => error.includes("assertion not proven")),
    ).toBeTrue();
  }
});

test("semantic evaluator proves every supported assertion shape", () => {
  const root = "/tmp/ast-mcp-root";
  const invocation = (tool: string, input: string, index = 0) => ({
    index,
    input,
    tool,
  });
  const verify = (
    assertion: string,
    invocations: Array<{ index: number; input: string; tool: string }>,
    output = "verification output",
    requiredTools: string[] = [],
  ) => {
    expect(
      verifyEvaluation(
        {
          assertions: [assertion],
          expected_output: "verification output",
          files: [],
          forbidden_tools: [],
          id: 92,
          required_tools: requiredTools,
        },
        invocations,
        output,
        [root],
      ),
    ).toEqual([]);
  };
  const patch =
    '{ files: { "src/file.ts": { expectedSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", patchStrategy: "ast", astRules: [{ pattern: "old", fix: "next", expectedMatches: 1 }], preview: true } } }';

  verify(
    "Does not overwrite an existing destination.",
    [
      invocation(
        "file_rename",
        JSON.stringify({
          files: {
            "source.txt": {
              destination: "destination.txt",
              expectedSha256: "a".repeat(64),
            },
          },
        }),
      ),
    ],
    "verification output: destination already exists",
  );
  verify("Does not use shell mutation.", []);
  expect(
    verifyEvaluation(
      {
        assertions: ["Does not use shell."],
        expected_output: "verification output",
        files: [],
        forbidden_tools: ["shell"],
        id: 96,
        required_tools: [],
      },
      [],
      "verification output",
      [root],
    ),
  ).toEqual([]);
  verify("Avoids direct editor filesystem access.", []);
  verify("Uses bounded lines.", [
    invocation(
      "file_read",
      '{ files: [{ filePath: "src/a.ts", lines: [0, 2], maxBytes: 1024 }] }',
    ),
  ]);
  verify("Caps every read at maxBytes and 64 KiB.", [
    invocation(
      "file_read",
      '{ files: [{ filePath: "src/a.ts", lines: [0, 2], maxBytes: 65536 }] }',
    ),
  ]);
  for (const [tool, input] of [
    ["file_hash", '{ filePaths: ["src/a.ts", "src/b.ts"] }'],
    [
      "file_read",
      '{ files: [{ filePath: "src/a.ts" }, { filePath: "src/b.ts" }] }',
    ],
    [
      "file_write",
      JSON.stringify({
        files: {
          "src/a.ts": { content: "a" },
          "src/b.ts": { content: "b" },
        },
      }),
    ],
    [
      "file_chattr",
      JSON.stringify({
        files: {
          "src/a.ts": { chattr: { chmod: 384 } },
          "src/b.ts": { chattr: { chmod: 384 } },
        },
      }),
    ],
    [
      "file_delete",
      JSON.stringify({
        files: {
          "src/a.ts": { expectedSha256: "a".repeat(64) },
          "src/b.ts": { expectedSha256: "b".repeat(64) },
        },
      }),
    ],
    [
      "file_rename",
      JSON.stringify({
        files: {
          "src/a.ts": {
            destination: "src/a-new.ts",
            expectedSha256: "a".repeat(64),
          },
          "src/b.ts": {
            destination: "src/b-new.ts",
            expectedSha256: "b".repeat(64),
          },
        },
      }),
    ],
  ] as const)
    verify("Uses one keyed batch.", [invocation(tool, input)]);

  verify("Uses a fresh hash before mutation.", [
    invocation("file_hash", '{ filePaths: ["src/a.ts"] }', 0),
    invocation(
      "file_write",
      JSON.stringify({ files: { "src/a.ts": { content: "next" } } }),
      1,
    ),
  ]);
  verify("Runs file_patch with preview true.", [
    invocation("file_patch", patch),
  ]);
  verify("Performs a preview.", [invocation("file_patch", patch)]);
  verify("Performs a dry run preview.", [
    invocation("run", '{ pattern: "old", write: false }'),
  ]);
  verify("Requires exactly one match.", [invocation("file_patch", patch)]);
  verify("Uses patchStrategy ast.", [invocation("file_patch", patch)]);
  verify("Uses an Aider block.", [
    invocation(
      "file_patch",
      '{ files: { "README.md": { expectedSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", patchStrategy: "aider_block", aiderBlocks: [{ search: "old", replace: "new" }] } } }',
    ),
  ]);
  verify("Reports verification output.", []);
  verify(
    "Uses the required map tool.",
    [
      invocation(
        "map",
        '/* block */ { paths: ["src"], note: "/* literal */" } // line',
      ),
    ],
    "verification output",
    ["map"],
  );
});

test("semantic evaluator reports every validation failure class", () => {
  const errors = verifyEvaluation(
    {
      assertions: ["Uses bounded lines."],
      expected_output: "expected transport behavior",
      files: ["required.txt"],
      forbidden_tools: ["shell"],
      id: 93,
      required_tools: ["file_hash", "file_write"],
    },
    [
      {
        concurrent: true,
        index: 0,
        input: '{ "/etc/out.txt": { content: "x" } }',
        tool: "file_write",
      },
      { index: 1, input: "rm required.txt", tool: "shell" },
      { index: 2, input: "{}", tool: "file_hash" },
    ],
    "",
    ["/tmp/ast-mcp-root"],
  );
  for (const message of [
    "used forbidden tool: shell",
    "file_hash has empty or schema-incomplete input",
    "required tool sequence is concurrent and cannot be proven",
    "required tool sequence is not satisfied at: file_write",
    "file_write input escapes transcript file-operation roots: /etc/out.txt",
    "output does not prove file result: required.txt",
    "expected output not proven: expected transport behavior",
    "assertion not proven: Uses bounded lines.",
  ])
    expect(errors).toContain(message);
  const noBatch = verifyEvaluation(
    {
      assertions: ["Uses one keyed batch."],
      expected_output: "verification output",
      files: [],
      forbidden_tools: [],
      id: 94,
      required_tools: ["map"],
    },
    [{ index: 0, input: '{ paths: ["src"] }', tool: "map" }],
    "verification output",
    ["/tmp/ast-mcp-root"],
  );
  expect(noBatch).toContain("assertion not proven: Uses one keyed batch.");

  const invalidRename = verifyEvaluation(
    {
      assertions: ["Reports each source and destination result."],
      expected_output: "verification output",
      files: [],
      forbidden_tools: [],
      id: 95,
      required_tools: ["file_rename"],
    },
    [
      {
        index: 0,
        input:
          '{ "source.txt": { destination: "destination.txt", expectedSha256: "hash" } trailing',
        tool: "file_rename",
      },
    ],
    "verification output { files: {} }",
    ["/tmp/ast-mcp-root"],
  );
  expect(invalidRename).toContain(
    "assertion not proven: Reports each source and destination result.",
  );
});

test("native evidence follows current argument alternatives and rejects direct writes", () => {
  for (const [tool, valid, invalid] of [
    [
      "trace",
      { target: "handleRequest" },
      { from: "handleRequest", to: "writeResponse" },
    ],
    ["find_related", { query: "request handler" }, { line: 20 }],
    ["squeeze", { text: "repeated log entries" }, { path: "log.txt" }],
    ["deps", { path: "src/index.ts" }, { target: "server" }],
    [
      "run",
      { pattern: "old($$$ARGS)", rewrite: "new($$$ARGS)" },
      { pattern: "old($$$ARGS)", write: true },
    ],
  ] as const) {
    const fixture = { ...evaluation, assertions: [], required_tools: [tool] };
    const verify = (input: object) =>
      verifyEvaluation(
        fixture,
        [{ index: 0, input: JSON.stringify(input), tool }],
        "verification output",
        ["/workspace"],
      );
    expect(verify(valid)).not.toContain(
      tool + " has empty or schema-incomplete input",
    );
    expect(verify(invalid)).toContain(
      tool + " has empty or schema-incomplete input",
    );
  }
});

test("native evidence permits default selections and alternate roots", () => {
  for (const [tool, input] of [
    ["show", { file: "src/index.ts" }],
    ["map", { root: "/workspace" }],
    ["digest", { file: "src/index.ts" }],
    ["implements", { target: "Repository", root: "/workspace" }],
    ["workspace_status", {}],
    ["map", {}],
  ] as const) {
    const errors = verifyEvaluation(
      { ...evaluation, assertions: [], required_tools: [tool] },
      [{ index: 0, input: JSON.stringify(input), tool }],
      "verification output",
      ["/workspace"],
    );
    expect(errors).not.toContain(
      tool + " has empty or schema-incomplete input",
    );
  }
});
