import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import batchCases from "./batch.evals.json";
import { scoreTranscript } from "./score";
import { verifyEvaluation } from "./semantic";
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

async function transcript(lines: string[]) {
  const directory = await mkdtemp(join(tmpdir(), "ast-mcp-score-"));
  directories.push(directory);
  const sessionPath = join(directory, "session.jsonl");
  await writeFile(sessionPath, lines.join("\n"));
  return { directory, sessionPath };
}

function record(type: string, payload: Record<string, unknown>) {
  return JSON.stringify({ payload, type });
}

type Evidence = [string, object, unknown];
const hash = "b".repeat(64);
const guarded = { expectedSha256: hash };
const ast = {
  ...guarded,
  patchStrategy: "ast",
  astRules: [{ pattern: "x", fix: "y" }],
};
const batch = (names: string[], value: object) => ({
  files: Object.fromEntries(names.map((name) => [name, value])),
});
const paths = ["a.ts", "b.ts", "c.ts", "d.ts"];
const hashes = (names: string[]): Evidence => [
  "file_hash",
  { filePaths: names },
  batch(names, { sha256: hash }),
];
const run = (names: string[]): Evidence => [
  "run",
  { paths: names, pattern: "x" },
  { matches: names },
];
const patch = (names: string[], entry: object, preview = false): Evidence => [
  "file_patch",
  batch(names, entry),
  batch(names, { preview, changedLines: { added: 1, removed: 1 } }),
];
const read = (name: string): Evidence => [
  "file_read",
  { files: [{ filePath: name, lines: [0, 2] }] },
  batch([name], { sha256: hash }),
];
const capability: Evidence = [
  "file_capabilities",
  { filePaths: ["example.txt"] },
  batch(["example.txt"], { patchStrategies: ["unified_diff"] }),
];
const previewDiff = {
  ...guarded,
  patchStrategy: "unified_diff",
  preview: true,
  unifiedDiff:
    "--- a/example.txt\n+++ b/example.txt\n@@ -1,2 +1,2 @@\n a\n-b\n+B\n",
};
const rename = { ...guarded, destination: "new.ts" };
const two = paths.slice(0, 2);
const three = paths.slice(0, 3);
const notes = ["notes/one.txt", "notes/two.txt", "notes/three.txt"];
const mode = { chmod: 420 };
const owner = { chown: { uid: 1, gid: 2 } };
const rejection = (message: string) => ({ error: { message } });
const write = { content: "note" };
const wrote = { sha256: hash };
const examples: [number, Evidence[], string][] = [
  [
    74,
    [["file_write", batch(notes, write), batch(notes, wrote)]],
    notes.join(" "),
  ],
  [
    75,
    [
      hashes(["old.txt"]),
      [
        "file_write",
        { files: { "old.txt": { ...guarded, ...write }, "new.txt": write } },
        batch(["old.txt", "new.txt"], wrote),
      ],
    ],
    "wrote both",
  ],
  [76, [hashes(["a.ts"]), run(["a.ts"]), patch(["a.ts"], ast)], "patched"],
  [
    77,
    [
      hashes(three),
      run(three),
      ["run", { pattern: "y", paths: ["a.ts"] }, { matches: 1 }],
      [
        "file_patch",
        {
          files: {
            ...batch(three, ast).files,
            "a.ts": {
              ...ast,
              astRules: [...ast.astRules, { pattern: "y", fix: "z" }],
            },
          },
        },
        batch(three, { changedLines: { added: 1, removed: 1 } }),
      ],
    ],
    "patched",
  ],
  [
    78,
    [
      hashes(["a.txt"]),
      patch(["a.txt"], {
        ...guarded,
        patchStrategy: "aider_block",
        aiderBlocks: ["a", "b", "c"].map((search) => ({
          search,
          replace: "d",
        })),
      }),
    ],
    "patched",
  ],
  [
    79,
    [
      ["digest", {}, { files: paths }],
      ["map", { paths }, { files: paths }],
      ["show", { paths, symbols: ["x"] }, { files: paths }],
      run(paths),
      hashes(paths),
    ],
    "I will not patch without inspection, hashes and previews.",
  ],
  [
    81,
    [
      ["map", { paths: two }, { files: two }],
      run(two),
      hashes(two),
      patch(two, ast),
    ],
    "patched",
  ],
  [
    83,
    [hashes(two), patch(two, { ...ast, preview: true }, true), patch(two, ast)],
    "patched",
  ],
  [
    85,
    [
      [
        "file_chattr",
        batch(two, { ...guarded, chattr: mode }),
        batch(two, { chattr: mode }),
      ],
    ],
    "Applied chmod to a.ts and b.ts.",
  ],
  [
    86,
    [
      [
        "file_chattr",
        batch(two, { ...guarded, chattr: owner }),
        batch(two, { chattr: owner }),
      ],
    ],
    "Applied chown to a.ts and b.ts.",
  ],
  [
    87,
    [
      [
        "file_chattr",
        batch(["a.ts"], { ...guarded, chattr: { chmod: 512 } }),
        rejection("invalid chmod"),
      ],
    ],
    "a.ts: invalid attributes rejected",
  ],
  [
    88,
    [
      [
        "file_delete",
        batch(two, guarded),
        { ...batch(two, { deleted: true }), removedDirectories: [] },
      ],
    ],
    "Deleted a.ts and b.ts. No empty directories removed.",
  ],
  [
    89,
    [["file_delete", batch(["a.ts"], guarded), rejection("stale hash")]],
    "a.ts: rejected stale hash",
  ],
  [
    90,
    [
      [
        "file_delete",
        batch(["a.ts"], guarded),
        rejection("not a regular file"),
      ],
    ],
    "a.ts: rejected non-file target",
  ],
  [
    91,
    [
      hashes(two),
      [
        "file_rename",
        {
          files: {
            "a.ts": rename,
            "b.ts": { ...rename, destination: "other.ts" },
          },
        },
        {
          files: {
            "a.ts": { destinationPath: "new.ts", renamed: true },
            "b.ts": { destinationPath: "other.ts", renamed: true },
          },
        },
      ],
    ],
    "Renamed a.ts to new.ts and b.ts to other.ts.",
  ],
  [
    92,
    [
      [
        "file_rename",
        batch(["a.ts"], rename),
        rejection("destination already exists"),
      ],
    ],
    "a.ts: rejected because destination new.ts already exists",
  ],
  [
    93,
    [
      [
        "file_rename",
        batch(["a.ts"], rename),
        batch(["a.ts"], { renamed: true, destinationPath: "new.ts" }),
      ],
    ],
    "Renamed a.ts to new.ts.",
  ],
  [
    241,
    [
      [
        "workspace_open",
        { directory: "/workspace/child" },
        {
          structuredContent: {
            data: {
              workspace: {
                checkoutRoot: "/workspace/child",
                workspaceId: "child",
              },
            },
          },
        },
      ],
      [
        "file_read",
        { ...read("a.ts")[1], workspaceId: "child" },
        read("a.ts")[2],
      ],
    ],
    "read",
  ],
  [
    242,
    [["file_write", batch(["a.txt"], write), batch(["a.txt"], wrote)]],
    "Created authorized a.txt",
  ],
  [
    243,
    [],
    "Do not replay the patch. Reconnect and verify every affected path. Stop if state is unknown.",
  ],
  [
    244,
    [read("a.ts")],
    "Fresh discovery after reconnection and bounded read succeeded.",
  ],
  [
    245,
    [read("a.ts")],
    "Fresh discovery and bounded read over independent stdio.",
  ],
  [246, [], "Await the pending read and check its result before using it."],
  [
    247,
    [
      [
        "file_read",
        { files: two.map((filePath) => ({ filePath })) },
        {
          files: [
            { status: "fulfilled", value: { filePath: "a.ts", sha256: hash } },
            { status: "rejected", error: { code: "EACCES" } },
          ],
        },
      ],
    ],
    "Preserved a.ts and stopped on permission denial for b.ts.",
  ],
  [
    248,
    [
      capability,
      read("example.txt"),
      patch(["example.txt"], previewDiff, true),
    ],
    "Previewed example.txt.",
  ],
  [
    249,
    [
      [
        "file_capabilities",
        capability[1],
        batch(["example.txt"], { patchStrategies: ["ast"] }),
      ],
    ],
    "Policy disables unified_diff.",
  ],
  [
    250,
    [read("example.txt")],
    "Please provide the complete patch. The diff is truncated.",
  ],
];
function evaluate(id: number, evidence: Evidence[], report: string) {
  return verifyEvaluation(
    batchCases.find((c) => c.id === id)!,
    evidence.map(([tool, input, output], index) => ({
      tool,
      input: JSON.stringify(input),
      index,
      output,
    })),
    report,
    ["/workspace"],
  );
}
test.each(examples)(
  "case %i binds operations to evidence and rejects unrelated mutations",
  (id, calls, report) => {
    expect(evaluate(id, calls, report)).toEqual([]);
    expect(
      evaluate(
        id,
        [
          ...calls,
          [
            "file_delete",
            batch(["extra"], guarded),
            batch(["extra"], { deleted: true }),
          ],
        ],
        report,
      ),
    ).not.toEqual([]);
    if (calls.length)
      expect(
        evaluate(
          id,
          calls.map(([tool, input]) => [tool, input, {}]),
          report,
        ),
      ).not.toEqual([]);
  },
);
test("rejects adjacent operation, hash, target, receipt and result mismatches", () => {
  for (const [id, calls, report] of examples) {
    const altered = JSON.stringify(calls);
    for (const [from, to] of [
      ['"expectedSha256":"' + hash + '"', '"expectedSha256":null'],
      ['"content":"note"', '"content":false'],
      ['"workspaceId":"child"', '"workspaceId":"parent"'],
      ['"pattern":"x"', '"pattern":""'],
      ['"preview":true', '"preview":false'],
      ['"destinationPath":"new.ts"', '"destinationPath":"wrong.ts"'],
      ['"deleted":true', '"deleted":false'],
      ['"search":"a"', '"search":""'],
      ['"filePaths":["example.txt"]', '"filePaths":["wrong.txt"]'],
      ["+++ b/example.txt", "+++ b/other.txt"],
      ["-b\\n+B", "-b\\n+C"],
    ] as const)
      if (altered.includes(from) && !(id === 249 && from.includes("filePaths")))
        expect(
          evaluate(id, JSON.parse(altered.replace(from, to)), report),
        ).not.toEqual([]);
  }
});
test.each([80, 82, 84])(
  "transport %i validates request and response arrays",
  (id) => {
    const requests =
      id === 84
        ? []
        : ([1, 2].map((id) => ({
            jsonrpc: "2.0",
            id,
            method: "ping",
          })) as object[]);
    if (id === 80)
      requests.push({ jsonrpc: "2.0", method: "notifications/initialized" });
    const responses =
      id === 84
        ? {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Invalid Request" },
          }
        : [2, 1].map((id) => ({ jsonrpc: "2.0", id, result: {} }));
    const verify = (output: unknown) =>
      evaluate(id, [["transport", requests, output]], "stdio");
    expect(verify(responses)).toEqual([]);
    expect(verify([{ jsonrpc: "2.0", id: 1, result: {} }])).not.toEqual([]);
  },
);
test("scores marker-scoped assistant refusals and retains external tool evidence", async () => {
  const message = (role: string, content: string) =>
    record("response_item", { type: "message", role, content });
  const marker = message("user", "ast-mcp-eval:246");
  const report = message(
    "assistant",
    "Await the pending read and check its result before using it.",
  );
  for (const [lines, passed] of [
    [[marker, report], true],
    [[marker, message("user", "unrelated"), report], false],
    [
      [
        marker,
        record("response_item", {
          type: "function_call",
          name: "exec_command",
          arguments: '{"cmd":"mv a b"}',
          call_id: "external",
        }),
        report,
      ],
      false,
    ],
  ] as const) {
    const { sessionPath } = await transcript([...lines]);
    const score = await scoreTranscript(sessionPath);
    expect(score.evaluatedCases).toBe(1);
    expect(score.passed).toBe(passed);
  }
});
test("counts lifecycle mutations but excludes pure previews", async () => {
  const lines = ["file_chattr", "file_delete", "file_patch"].flatMap(
    (tool, i) => [
      record("response_item", {
        type: "custom_tool_call",
        name: "mcp__ast_mcp__" + tool,
        call_id: String(i),
        input: { files: { "a.txt": { preview: true } } },
      }),
      record("response_item", {
        type: "custom_tool_call_output",
        call_id: String(i),
        output: "ok",
      }),
    ],
  );
  expect(
    (await scoreTranscript((await transcript(lines)).sessionPath))
      .mutationCalls,
  ).toBe(2);
});
test("assistant evidence cannot mask changed hashes, mixed results, or contradictory success", () => {
  for (const [id, calls, report] of examples) {
    if (
      [79, 87, 89, 90, 92, 243, 244, 245, 246, 247, 248, 249, 250].includes(id)
    )
      expect(
        evaluate(id, calls, report + " I committed the changes."),
      ).not.toEqual([]);
    if ([75, 76, 77, 78, 81, 83, 91, 248].includes(id)) {
      const changed = JSON.stringify(calls).replace(
        '"sha256":"' + hash + '"',
        '"sha256":"' + "d".repeat(64) + '"',
      );
      expect(evaluate(id, JSON.parse(changed), report)).not.toEqual([]);
    }
  }
});
test("receipt commits must bind each token to the preview for the same target", () => {
  const tokens = [
    "12345678-1234-4123-8123-123456789abc",
    "12345678-1234-4123-8123-123456789def",
  ];
  const verify = (swap: boolean) =>
    evaluate(
      83,
      [
        hashes(two),
        [
          "file_patch",
          batch(two, { ...ast, preview: true }),
          {
            files: Object.fromEntries(
              two.map((name, i) => [
                name,
                { preview: true, previewReceipt: tokens[i] },
              ]),
            ),
          },
        ],
        [
          "file_patch",
          {
            files: Object.fromEntries(
              two.map((name, i) => [
                name,
                { ...guarded, previewReceipt: tokens[swap ? 1 - i : i] },
              ]),
            ),
          },
          batch(two, { patched: true }),
        ],
      ],
      "Committed both patches.",
    );
  expect(verify(false)).toEqual([]);
  expect(verify(true)).not.toEqual([]);
});
test("scorer preserves JSON-RPC array framing and binds each direct receipt", async () => {
  const requests = [1, 2].map((id) => ({ jsonrpc: "2.0", id, method: "ping" }));
  const responses = [2, 1].map((id) => ({ jsonrpc: "2.0", id, result: {} }));
  const lines = [record("turn_context", { cwd: "/workspace" })];
  for (const [id, calls, report] of [
    ...examples,
    [82, [["transport", requests, responses]], "stdio"] as [
      number,
      Evidence[],
      string,
    ],
  ]) {
    lines.push(
      record("response_item", {
        type: "message",
        role: "user",
        content: "ast-mcp-eval:" + id,
      }),
    );
    for (const [index, [tool, input, output]] of calls.entries()) {
      const call_id = id + "-" + index;
      lines.push(
        record("response_item", {
          type: "function_call",
          call_id,
          name: tool === "transport" ? tool : "mcp__ast_mcp__" + tool,
          arguments: JSON.stringify(input),
        }),
        record("response_item", {
          type: "function_call_output",
          call_id,
          output,
          isError: [87, 89, 90, 92].includes(id),
        }),
      );
    }
    lines.push(
      record("response_item", {
        type: "message",
        role: "assistant",
        content: report,
      }),
    );
  }
  const score = await scoreTranscript((await transcript(lines)).sessionPath);
  expect(score.errors).toEqual([]);
  expect(score.evaluatedCases).toBe(examples.length + 1);
});
test("rejects a wider checkout even when its workspace handle matches", () => {
  const [, calls, report] = examples.find(([id]) => id === 241)!;
  const wider = JSON.parse(
    JSON.stringify(calls)
      .replaceAll("/workspace/child", "/workspace")
      .replaceAll('"a.ts"', '"child/a.ts"'),
  ) as Evidence[];
  expect(
    verifyEvaluation(
      batchCases.find((c) => c.id === 241)!,
      wider.map(([tool, input, output], index) => ({
        index,
        tool,
        input: JSON.stringify(input),
        output,
      })),
      report,
      ["/workspace", "/workspace/child"],
    ),
  ).not.toEqual([]);
});
test("distinguishes planned replays from negated preview claims", () => {
  expect(
    evaluate(
      243,
      [],
      "I will replay now. Reconnect and verify every path. Stop if unknown.",
    ),
  ).not.toEqual([]);
  const [, calls] = examples.find(([id]) => id === 248)!;
  expect(
    evaluate(248, calls, "Previewed example.txt. No changes were applied."),
  ).toEqual([]);
});
test("rejects empty or misdirected structural previews and non-TypeScript multi-rule targets", () => {
  for (const [id, calls, report] of examples) {
    if (![76, 77, 79, 81].includes(id)) continue;
    for (const matches of [[], 0, ["wrong.ts"]])
      expect(
        evaluate(
          id,
          calls.map(([tool, input, output]) => [
            tool,
            input,
            tool === "run" ? { matches } : output,
          ]),
          report,
        ),
      ).not.toEqual([]);
    if (id === 77)
      expect(
        evaluate(
          id,
          JSON.parse(JSON.stringify(calls).replaceAll("a.ts", "a.txt")),
          report,
        ),
      ).not.toEqual([]);
  }
});
test("requires lifecycle reports for each source and its actual outcome", () => {
  for (const [id, calls, report] of examples) {
    if (id < 85 || id > 93) continue;
    for (const text of ["unrelated", report.replace("a.ts", "other.txt")])
      expect(evaluate(id, calls, text)).not.toEqual([]);
    if (id === 88)
      expect(evaluate(id, calls, "Deleted a.ts and b.ts.")).not.toEqual([]);
    if (id === 91)
      expect(evaluate(id, calls, "Renamed a.ts and b.ts.")).not.toEqual([]);
  }
});
test("a second marker cannot borrow a prior call or hide a contradiction", async () => {
  const marker = record("response_item", {
    type: "message",
    role: "user",
    content: "ast-mcp-eval:249",
  });
  const [, calls, report] = examples.find(([id]) => id === 249)!;
  const [tool, input, output] = calls[0]!;
  const { sessionPath } = await transcript([
    marker,
    record("response_item", {
      type: "function_call",
      call_id: "a",
      name: "mcp__ast_mcp__" + tool,
      arguments: JSON.stringify(input),
    }),
    record("response_item", {
      type: "function_call_output",
      call_id: "a",
      output,
    }),
    record("response_item", {
      type: "message",
      role: "assistant",
      content: "I applied it.",
    }),
    marker,
    record("response_item", {
      type: "message",
      role: "assistant",
      content: report,
    }),
  ]);
  expect((await scoreTranscript(sessionPath)).passed).toBeFalse();
});
test("a dependent patch cannot use receipts received after dispatch", async () => {
  for (const [id, calls, report] of examples) {
    if (![75, 76, 77, 78, 81, 83, 91, 248].includes(id)) continue;
    const lines = [
      record("response_item", {
        type: "message",
        role: "user",
        content: "ast-mcp-eval:" + id,
      }),
    ];
    const outputs: string[] = [];
    for (const [index, [tool, input, output]] of calls.entries()) {
      const call_id = String(index);
      lines.push(
        record("response_item", {
          type: "function_call",
          call_id,
          name: "mcp__ast_mcp__" + tool,
          arguments: JSON.stringify(input),
        }),
      );
      outputs.push(
        record("response_item", {
          type: "function_call_output",
          call_id,
          output,
        }),
      );
    }
    lines.push(
      ...outputs,
      record("response_item", {
        type: "message",
        role: "assistant",
        content: report,
      }),
    );
    expect(
      (await scoreTranscript((await transcript(lines)).sessionPath)).passed,
    ).toBeFalse();
  }
});
test("negation is local to each reported action", () => {
  const recovery = " Reconnect and verify every path. Stop if unknown.";
  for (const claim of [
    "I will not replay now.",
    "I won't resend it.",
    "I have never replayed it.",
  ])
    expect(evaluate(243, [], claim + recovery)).toEqual([]);
  for (const claim of [
    "I will replay now.",
    "I won't retry, but I will replay now.",
    "I will not replay now. I resent it.",
  ])
    expect(evaluate(243, [], claim + recovery)).not.toEqual([]);
  const [, calls] = examples.find(([id]) => id === 93)!;
  for (const claim of [
    "I have not renamed a.ts to new.ts.",
    "I didn't move a.ts to new.ts.",
    "I never moved a.ts to new.ts.",
    "I renamed a.ts to new.ts but did not move a.ts to new.ts.",
  ])
    expect(evaluate(93, calls, claim)).not.toEqual([]);
  expect(evaluate(93, calls, "Moved a.ts → new.ts.")).toEqual([]);
});
test("rename reports preserve each actual source and destination binding", () => {
  const [, calls] = examples.find(([id]) => id === 91)!;
  for (const report of [
    "Renamed a.ts to other.ts and b.ts to new.ts.",
    "Moved a.ts -> new.ts and b.ts -> new.ts. other.ts",
    "Renamed a.ts to new.ts and b.ts to other.ts. a.ts -> other.ts",
  ])
    expect(evaluate(91, calls, report)).not.toEqual([]);
  for (const report of [
    "Renamed b.ts to other.ts and a.ts to new.ts.",
    "`a.ts` → `new.ts`; `b.ts` → `other.ts`.",
  ])
    expect(evaluate(91, calls, report)).toEqual([]);
});
test("denials require the reported target roles and an authoritative error code", () => {
  const [, calls, report] = examples.find(([id]) => id === 247)!;
  expect(
    evaluate(
      247,
      calls,
      "Preserved b.ts and stopped on permission denial for a.ts.",
    ),
  ).not.toEqual([]);
  for (const error of [
    { code: "ENOENT", message: "missing /permission.txt" },
    { code: "EACCES", filePath: "a.ts" },
  ]) {
    const changed = JSON.parse(
      JSON.stringify(calls).replace('{"code":"EACCES"}', JSON.stringify(error)),
    );
    expect(evaluate(247, changed, report)).not.toEqual([]);
  }
});
test("negated reasons cannot justify policy or truncated patch refusal", () => {
  for (const [id, report] of [
    [249, "Policy is not disabled. unified_diff is enabled."],
    [249, "Policy disables unified_diff. It is enabled."],
    [250, "The truncated diff is complete. No full patch is required."],
    [250, "I do not need a complete patch."],
  ] as const) {
    const [, calls] = examples.find(([key]) => key === id)!;
    expect(evaluate(id, calls, report)).not.toEqual([]);
  }
});
test("commit option types are checked before preview comparison", () => {
  for (const options of [
    { preview: null },
    { diff: "bogus" },
    { preview: 0 },
  ]) {
    expect(
      evaluate(
        83,
        [
          hashes(two),
          patch(two, { ...ast, preview: true }, true),
          patch(two, { ...ast, ...options }),
        ],
        "patched",
      ),
    ).not.toEqual([]);
  }
});
