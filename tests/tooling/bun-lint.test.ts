import { expect, test } from "bun:test";

async function lintExample(source: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "lint",
      "--no-script",
      "--report-unused-disable-directives",
      "--stdin",
      "--stdin-filename=example.ts",
      "--format=json",
    ],
    { stdin: new Blob([source]), stdout: "pipe", stderr: "pipe" },
  );
  const [exitCode, output, errors] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  return { exitCode, output, errors };
}

test("native lint accepts cleanup without control flow", async () => {
  const result = await lintExample(
    "export function example(cleanup: () => void) { try { return 1; } finally { cleanup(); } }",
  );
  expect(result.exitCode, result.errors).toBe(0);
});

test("native lint rejects cleanup that overrides a result", async () => {
  const result = await lintExample(
    "export function example() { try { return 1; } finally { return 2; } }",
  );
  expect(result.exitCode, result.errors).toBe(1);
  expect(result.output).toContain("no-unsafe-finally");
});
