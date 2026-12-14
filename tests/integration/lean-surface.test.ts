import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Benchmark scripts sit outside tsconfig's file list; import dynamically
// like tests/tooling/file-operations-benchmark.test.ts does.
const benchmarkPath = fileURLToPath(
  new URL("../../scripts/benchmark/benchmark-lean-surface.ts", import.meta.url),
);
const {
  assertHonestSearch,
  buildLeanFixture,
  createLeanHarness,
  executeLeanTasks,
  LEAN_CALL_TARGETS,
} = await import(benchmarkPath);

type LeanReply = { isError?: boolean; structuredContent?: unknown };

function dataOf(reply: LeanReply): Record<string, any> {
  expect(reply.isError, JSON.stringify(reply)).not.toBeTrue();
  return (reply.structuredContent as any).data;
}

test("zenlev-shaped lean tasks complete within call targets with no false-empty results", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-lean-surface-"));
  const harness = createLeanHarness(root);
  try {
    const fixture = await buildLeanFixture(root);
    expect(fixture.broadFileCount).toBeGreaterThan(200);
    expect((await stat(fixture.bigFile)).size).toBeGreaterThan(128 * 1024);

    const results = await executeLeanTasks(harness.call, fixture);

    // literal-search-large-file: one text_search call over the >128KB file.
    const literal = results["literal-search-large-file"]!;
    expect(literal.calls).toBeLessThanOrEqual(
      LEAN_CALL_TARGETS["literal-search-large-file"]!,
    );
    const literalData = dataOf(literal.replies[0]!);
    expect(() => assertHonestSearch(literalData)).not.toThrow();
    expect(literalData.total).toBe(5);
    expect(literalData.items).toHaveLength(5);
    expect(
      literalData.items.every((item: any) => item.path === "big.ts"),
    ).toBeTrue();

    // broad-symbol-search: one call, plus one continuation only if truncated.
    const broad = results["broad-symbol-search"]!;
    expect(broad.calls).toBeLessThanOrEqual(2);
    if (broad.calls === 2)
      expect(dataOf(broad.replies[0]!).truncated).toBeTrue();
    let broadTotal = 0;
    for (const reply of broad.replies) {
      const data = dataOf(reply);
      expect(() => assertHonestSearch(data)).not.toThrow();
      broadTotal += data.total;
      expect(data.scan.candidates).toBeGreaterThan(200);
    }
    expect(broadTotal).toBeGreaterThanOrEqual(fixture.broadFileCount);

    // same-file-callers: one callers call finds the same-file caller.
    const callers = results["same-file-callers"]!;
    expect(callers.calls).toBe(LEAN_CALL_TARGETS["same-file-callers"]);
    const callersData = dataOf(callers.replies[0]!);
    expect(() => assertHonestSearch(callersData)).not.toThrow();
    expect(callersData.total).toBe(1);
    expect(callersData.items).toHaveLength(1);
    expect(JSON.stringify(callersData.items[0])).toContain("leanCaller");
    expect(JSON.stringify(callersData.items[0])).not.toContain("..");

    // match-lines-read: one lean file_read returns only matching ranges.
    const match = results["match-lines-read"]!;
    expect(match.calls).toBe(LEAN_CALL_TARGETS["match-lines-read"]);
    const matchFile = dataOf(match.replies[0]!).files[0].value;
    expect(matchFile.matches).toEqual([
      { line: 101, column: 1, text: "NEEDLE alpha" },
      { line: 5001, column: 3, text: "xxNEEDLE yyNEEDLE" },
      { line: 5001, column: 12, text: "xxNEEDLE yyNEEDLE" },
    ]);
    expect(matchFile.content).toBe("NEEDLE alpha\nxxNEEDLE yyNEEDLE\n");
    expect(matchFile.sha256).toBeTruthy();
    expect("capabilities" in matchFile).toBeFalse();

    // partial-batch: one file_read batch keeps siblings of the missing file.
    const batch = results["partial-batch"]!;
    expect(batch.calls).toBe(LEAN_CALL_TARGETS["partial-batch"]);
    const batchFiles = dataOf(batch.replies[0]!).files;
    expect(batchFiles.map((entry: any) => entry.status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
      "fulfilled",
    ]);

    // patch-from-read-sha: read + patch, no file_hash round-trip.
    const patch = results["patch-from-read-sha"]!;
    expect(patch.calls).toBe(LEAN_CALL_TARGETS["patch-from-read-sha"]);
    for (const reply of patch.replies) dataOf(reply);
    expect(await readFile(fixture.patchFile, "utf8")).toContain("'after'");
  } finally {
    await harness.close();
    await rm(root, { force: true, recursive: true });
  }
}, 120_000);
