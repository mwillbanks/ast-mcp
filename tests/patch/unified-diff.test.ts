import { expect, spyOn, test } from "bun:test";

import { prepareUnifiedDiff } from "../../src/patch/strategy/unifiedDiff";

const update = "@@ -1,2 +1,2 @@\n a\n-b\n+B\n";
const marker = "\\ No newline at end of file\n";
const apply = (source: string, diff: string) =>
  prepareUnifiedDiff(source, "dir/file.txt", diff).candidate;

test("native matching handles relocation, repeats, named patches and line endings", () => {
  for (const header of [
    "",
    "--- dir/file.txt\n+++ dir/file.txt\n",
    "--- a/dir/file.txt\n+++ b/dir/file.txt\n",
  ])
    expect(apply("X\na\nb\n", header + update)).toBe("X\na\nB\n");
  expect(apply("x\nx\n", "@@ -2 +2 @@ label\n-x\n+X\n")).toBe("x\nX\n");
  expect(apply("a\r\nb\r\n", update.replaceAll("\n", "\r\n"))).toBe(
    "a\r\nB\r\n",
  );
  expect(apply("\uFEFFa\nb\n", update)).toBe("\uFEFFa\nB\n");
  expect(
    apply("\uFEFFa\n", Bun.diff.createPatch("\uFEFFa\n", "\uFEFFA\n")),
  ).toBe("\uFEFFA\n");
  expect(() => apply(" a\nb\n", update)).toThrow(
    expect.objectContaining({ code: "unified_diff_no_match" }),
  );
  expect(apply("a", "@@ -1 +1 @@\n-a\n" + marker + "+A\n" + marker)).toBe("A");
  expect(apply("a", "@@ -1 +1 @@\n-a\n" + marker + "+A\n")).toBe("A\n");
  expect(apply("a\n", "@@ -1 +1 @@\n-a\n+A\n" + marker)).toBe("A");
});

test("complete insert, delete and multi-hunk operations preserve native bytes", () => {
  expect(apply("", "@@ -0,0 +1 @@\n+x\n")).toBe("x\n");
  expect(apply("x\n", "@@ -1 +0,0 @@\n-x\n")).toBe("");
  expect(apply("-- a\n", "@@ -1 +1 @@\n--- a\n+++ b\n")).toBe("++ b\n");
  expect(apply("a\nb\nc\nd\n", update + "@@ -4 +4 @@\n-d\n+D")).toBe(
    "a\nB\nc\nD\n",
  );
});

test("rejects all unconsumed, malformed and foreign input", () => {
  for (const diff of [
    "",
    "   ",
    "@@ -1 +1 @@\n a\n",
    "@@ -0 +1 @@\n-a\n+A\n",
    "@@ -1,2 +1 @@\n-a\n+A\n",
    "@@ -1 +1 @@\n-a\n+A\n+B\n",
    "@@ -1 +1 @@\na\n+A\n",
    "@@ -1 +1 @@\n" + marker + "-a\n+A\n",
    "@@ -1 +1 @@\n-a\n+A\n" + marker + marker,
    "@@ -1,2 +1 @@\n-a\n" + marker + "-b\n+A\n",
    "@@ -1 +1,2 @@\n-a\n+A\n" + marker + "+B\n",
    update + marker + "@@ -3 +3 @@\n-c\n+C\n",
    update + "... diff truncated",
    update + "\n",
    update + "comment\n",
    update + "@@ -3 +3 @@\n-c\n",
    update + "--- dir/file.txt\n+++ dir/file.txt\n" + update,
    "--- dir/file.txt\n" + update,
    "+++ dir/file.txt\n" + update,
    "--- other.txt\n+++ dir/file.txt\n" + update,
    "--- a/dir/file.txt\n+++ b/other.txt\n" + update,
    "--- a/../dir/file.txt\n+++ b/../dir/file.txt\n" + update,
    "--- /dev/null\n+++ dir/file.txt\n" + update,
    "diff --git a/dir/file.txt b/dir/file.txt\n" + update,
    "old mode 100644\nnew mode 100755\n" + update,
    "GIT binary patch\n" + update,
    "rename from old\nrename to dir/file.txt\n" + update,
    update + "\0",
  ])
    expect(() => apply("a\nb\n", diff)).toThrow(
      expect.objectContaining({ code: "patch_strategy_arguments" }),
    );
});

test.each([
  [new SyntaxError("private context"), "patch_strategy_arguments"],
  [new Error("private context"), "patch_worker_error"],
] as const)("sanitizes native parser failures: %s", (failure, code) => {
  const mock = spyOn(Bun.diff, "parsePatch").mockImplementation(() => {
    throw failure;
  });
  try {
    const error = (() => {
      try {
        apply("a\nb\n", update);
      } catch (cause) {
        return cause;
      }
    })();
    expect(error).toMatchObject({ code });
    expect((error as Error).message).not.toContain("private context");
    expect((error as Error).stack).not.toContain("private context");
    expect((error as Error).cause).toBeUndefined();
    expect((error as { retryable?: boolean }).retryable).toBe(
      failure instanceof SyntaxError ? true : undefined,
    );
  } finally {
    mock.mockRestore();
  }
});

test("unknown native faults are sanitized but remain unexpected", () => {
  const mock = spyOn(Bun.diff, "applyPatch").mockImplementation(() => {
    throw new Error("private context");
  });
  try {
    expect(() => apply("a\nb\n", update)).toThrow(
      expect.objectContaining({
        code: "patch_worker_error",
        message: "Native unified diff preparation failed",
      }),
    );
  } finally {
    mock.mockRestore();
  }
});

test("late native mismatches are sanitized, including their stacks", () => {
  const error = (() => {
    try {
      apply(
        "a\nb\nactual-secret\n",
        update + "@@ -3 +3 @@\n-expected-secret\n+new\n",
      );
    } catch (cause) {
      return cause;
    }
  })();
  expect(error).toMatchObject({
    code: "unified_diff_no_match",
    retryable: true,
  });
  expect((error as Error).stack).not.toContain("secret");
  expect((error as Error).message).not.toContain("secret");
});
