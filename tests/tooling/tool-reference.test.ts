import { expect, spyOn, test } from "bun:test";
import { readFile } from "node:fs/promises";

import {
  captureToolReference,
  checkToolReference,
  stableReference,
} from "../../scripts/validation/check-tool-reference.ts";

const categories = [
  "workspaces",
  "files",
  "configuration",
  "code-intelligence",
  "indexing",
];
const reference = new URL(
  "../../website/content/docs/reference/tools/",
  import.meta.url,
);

function collectExamples(pages: string[]): Record<string, unknown[]> {
  const examples: Record<string, unknown[]> = {};
  for (const page of pages)
    for (const section of page.split(/^## /m).slice(1)) {
      const name = section.slice(0, section.indexOf("\n")).trim();
      const blocks = [
        ...section.matchAll(/\x60\x60\x60json\n([\s\S]*?)\x60\x60\x60/g),
      ];
      if (!blocks.length) throw new Error(`Missing example beneath ${name}`);
      for (const block of blocks) {
        const example = JSON.parse(block[1]!);
        if (example.name !== name)
          throw new Error(`Example ${example.name} is beneath ${name}`);
        (examples[name] ??= []).push(example.arguments);
      }
    }
  return examples;
}

test("canonical pages cover each registration once and every example satisfies its real schema", async () => {
  const pages = await Promise.all(
    categories.map((name) =>
      readFile(new URL(name + ".mdx", reference), "utf8"),
    ),
  );
  const headings = pages.flatMap((page) =>
    [...page.matchAll(/^## (\w+)$/gm)].map((match) => match[1]!),
  );
  const examples = collectExamples(pages);
  const skill = await readFile(
    new URL("../../templates/skills/ast-mcp/SKILL.md", import.meta.url),
    "utf8",
  );
  const calls = [
    ...skill.matchAll(/\x60\x60\x60json\n([\s\S]*?)\x60\x60\x60/g),
  ].map((block) => JSON.parse(block[1]!));
  expect(calls.map((call) => call.name)).toEqual([
    "file_read",
    "file_patch",
    "file_write",
  ]);
  for (const call of calls) examples[call.name]!.push(call.arguments);
  const [read, patch, create] = calls;
  const target = read.arguments.files[0];
  expect(target.lines).toEqual([0, 20]);
  const entry = patch.arguments.files[target.filePath];
  expect(entry).toMatchObject({ preview: true, diff: true });
  expect(Object.keys(create.arguments.files)).not.toContain(target.filePath);
  for (const value of Object.values(create.arguments.files))
    expect(value).not.toHaveProperty("expectedSha256");
  for (const [name, invalid] of [
    ["file_patch", { ...patch.arguments, preview: true }],
    [
      "file_write",
      { files: { "new.txt": { content: "", expectedSha256: null } } },
    ],
  ] as const) {
    expect(() =>
      captureToolReference({ ...examples, [name]: [invalid] }),
    ).toThrow();
  }
  for (const guide of ["patch-state-machine", "tool-catalog"]) {
    const source = await readFile(
      new URL(
        `../../templates/skills/ast-mcp/references/${guide}.md`,
        import.meta.url,
      ),
      "utf8",
    );
    const blocks = [
      ...source.matchAll(/\x60\x60\x60json\n([\s\S]*?)\x60\x60\x60/g),
    ];
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks)
      examples.file_patch!.push(JSON.parse(block[1]!));
  }
  const unified = examples.file_patch!.flatMap((example) =>
    Object.values(
      (example as { files: Record<string, Record<string, unknown>> }).files,
    ).filter((value) => value.patchStrategy === "unified_diff"),
  );
  expect(unified).toContainEqual(
    expect.objectContaining({
      unifiedDiff: "@@ -1,2 +1,2 @@\n a\n-b\n+B\n",
      preview: true,
      diff: true,
    }),
  );
  const entryForPatch = unified[0]!;
  for (const invalid of [
    { ...entryForPatch, unifiedDiff: "" },
    { ...entryForPatch, astRules: [] },
    { ...entryForPatch, aiderBlocks: [] },
    {
      ...entryForPatch,
      previewReceipt: "12345678-1234-4123-8123-123456789abc",
    },
    { patchStrategy: "unified_diff", diff: true },
  ])
    expect(() =>
      captureToolReference({
        ...examples,
        file_patch: [{ files: { "example.txt": invalid } }],
      }),
    ).toThrow();
  const actual = captureToolReference(examples);
  expect(headings.sort()).toEqual(actual.map((tool) => tool.name));
  expect(new Set(headings).size).toBe(actual.length);
  expect(Object.keys(examples).sort()).toEqual(actual.map((tool) => tool.name));
  for (const page of pages)
    expect(
      [...page.matchAll(/<ToolParameters name="(\w+)" \/>/g)].map(
        (match) => match[1],
      ),
    ).toEqual([...page.matchAll(/^## (\w+)$/gm)].map((match) => match[1]));
  expect(actual).toHaveLength(45);
  expect(
    actual.find((tool) => tool.name === "read_symbols")?.inputSchema,
  ).toMatchObject({
    properties: {
      symbols: { items: { maxLength: 256 }, maxItems: 100, minItems: 1 },
    },
    required: ["symbols"],
  });
  expect(
    actual.find((tool) => tool.name === "map")?.inputSchema,
  ).toHaveProperty("properties.detail");
  expect(() => captureToolReference({})).toThrow(
    "Missing documentation example",
  );
  const multiple = structuredClone(examples);
  multiple.file_hash!.push({ filePaths: ["value.txt"] });
  expect(captureToolReference(multiple)).toHaveLength(actual.length);
  multiple.file_hash!.unshift({ filePaths: [] });
  expect(() => captureToolReference(multiple)).toThrow();
  const empty = { ...examples, file_hash: [] };
  expect(() => captureToolReference(empty)).toThrow(
    "Missing documentation example",
  );
});

test("cursor is advertised only on native continuation tools", () => {
  const continuation = new Set([
    "digest",
    "find_related",
    "map",
    "run",
    "search",
    "show",
    "surface",
  ]);
  const native = [
    "map",
    "digest",
    "show",
    "read_symbols",
    "implements",
    "surface",
    "deps",
    "reverse_deps",
    "cycles",
    "graph",
    "search",
    "find_related",
    "callers",
    "callees",
    "trace",
    "impact",
    "context",
    "run",
    "squeeze",
  ];
  const actual = captureToolReference();
  for (const tool of actual.filter((entry) => native.includes(entry.name))) {
    const properties = (tool.inputSchema.properties ?? {}) as Record<
      string,
      unknown
    >;
    expect("cursor" in properties, tool.name).toBe(continuation.has(tool.name));
  }
});

test("documentation examples stay beneath their tool heading", () => {
  const example = (name: string) =>
    `\x60\x60\x60json\n${JSON.stringify({ name, arguments: {} })}\n\x60\x60\x60`;
  expect(() =>
    collectExamples([
      `## file_hash\n${example("file_read")}\n## file_read\n${example("file_hash")}`,
    ]),
  ).toThrow("is beneath");
  expect(() => collectExamples(["## file_hash\nNo example."])).toThrow(
    "Missing example",
  );
  expect(
    collectExamples([
      `## file_hash\n${example("file_hash")}\n${example("file_hash")}`,
    ]).file_hash,
  ).toHaveLength(2);
});

test("drift check rejects missing tools and schema changes while stable ordering is ignored", async () => {
  const actual = captureToolReference();
  await checkToolReference();
  await checkToolReference({ snapshot: JSON.stringify(actual) });
  await expect(checkToolReference({ snapshot: "[]" })).rejects.toThrow(
    "snapshot is stale",
  );
  const changed = structuredClone(actual);
  changed[0]!.description += " changed";
  await expect(
    checkToolReference({ snapshot: JSON.stringify(changed) }),
  ).rejects.toThrow("snapshot is stale");
  await expect(checkToolReference({ snapshot: "invalid" })).rejects.toThrow();
  const printed: string[] = [];
  await checkToolReference({
    print: true,
    output: (value) => printed.push(value),
  });
  expect(JSON.parse(printed[0]!)).toEqual(JSON.parse(stableReference(actual)));
  const output = spyOn(console, "log").mockImplementation(() => {});
  try {
    await checkToolReference({ print: true });
    expect(output).toHaveBeenCalledTimes(1);
  } finally {
    output.mockRestore();
  }
  expect(stableReference({ z: [null, { b: false, a: 0 }], a: "x" })).toBe(
    stableReference({ a: "x", z: [null, { a: 0, b: false }] }),
  );
});
