import { expect, test } from "bun:test";
import { appendFile, mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  buildLeanFixture,
  createLeanHarness,
  executeLeanTasks,
} from "../../scripts/benchmark/benchmark-lean-surface.ts";
import {
  LEAN_MAX_CALLS,
  type LeanTaskId,
} from "../../scripts/benchmark/lean-gate.ts";

test("cold samples reject incorrect results even when call counts pass", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-lean-surface-"));
  const harness = createLeanHarness(root);
  try {
    const fixture = await buildLeanFixture(root);
    expect(fixture.broadFileCount).toBe(210);
    expect((await stat(fixture.bigFile)).size).toBeGreaterThan(128 * 1024);

    const results = await executeLeanTasks(harness.call, fixture);
    for (const [task, target] of Object.entries(LEAN_MAX_CALLS)) {
      expect(results[task as LeanTaskId].calls).toBeLessThanOrEqual(target);
    }

    // Replay real replies to isolate each failure without rebuilding the fixture.
    function data(task: LeanTaskId) {
      return results[task].replies.map(
        (reply) =>
          (reply.structuredContent as { data: Record<string, any> }).data,
      );
    }
    const [literal] = data("literal-search-large-file");
    const pages = data("broad-symbol-search");
    const broad = {
      ...pages.at(-1),
      items: pages.flatMap((page) => page.items),
      total: fixture.broadFileCount,
    };
    const [callers] = data("same-file-callers");
    const [match] = data("match-lines-read");
    const [batch] = data("partial-batch");
    const [source, patch] = data("patch-from-read-sha");
    function replay(...pages: unknown[]) {
      const queue = [literal, ...pages, callers, match, batch, source, patch];
      return executeLeanTasks(
        async () => ({ structuredContent: { data: queue.shift() } }),
        fixture,
      );
    }
    const first = {
      ...broad,
      items: broad.items.slice(0, 200),
      total: 200,
      truncated: true,
      exhaustive: false,
      cursor: "next",
    };
    const last = { ...broad, items: broad.items.slice(200), total: 10 };
    expect((await replay(first, last))["broad-symbol-search"].calls).toBe(2);
    await expect(replay({ ...first, truncated: false }, last)).rejects.toThrow(
      "continuation",
    );
    await expect(replay({ ...first, cursor: undefined })).rejects.toThrow(
      "continuation",
    );
    await expect(
      replay(first, {
        ...last,
        items: [first.items[0], ...last.items.slice(1)],
      }),
    ).rejects.toThrow("duplicate");
    await expect(
      replay(first, { ...last, items: last.items.slice(1), total: 9 }),
    ).rejects.toThrow("incomplete");

    for (const candidates of ["210", 210.5, Infinity]) {
      await expect(replay({ ...broad, scan: { candidates } })).rejects.toThrow(
        "candidate count",
      );
    }
    for (const reply of [match, source]) {
      reply.files.push(reply.files[0]);
      await expect(replay(broad)).rejects.toThrow("one fulfilled outcome");
      reply.files.pop();
    }
    literal.items[3].column = 1;
    await expect(replay(broad)).rejects.toThrow("literal-search-large-file");
    literal.items[3].column = 8;
    callers.items[0].path = "other.ts";
    await expect(replay(broad)).rejects.toThrow("same-file-callers");
    callers.items[0].path = "same-file.ts";
    batch.files[1].error.code = "EACCES";
    await expect(replay(broad)).rejects.toThrow("partial-batch");
    batch.files[1].error.code = "ENOENT";
    batch.files[2].value.content = "one\n";
    await expect(replay(broad)).rejects.toThrow("partial-batch");
    batch.files[2].value.content = "two\n";
    const digest = source.files[0].value.sha256;
    source.files[0].value.sha256 = "0".repeat(64);
    await expect(replay(broad)).rejects.toThrow("source or digest");
    source.files[0].value.sha256 = digest;
    await appendFile(fixture.patchFile, "// unexpected trailing bytes\n");
    await expect(replay(broad)).rejects.toThrow("did not land");
  } finally {
    await harness.close();
    await rm(root, { force: true, recursive: true });
  }
}, 120_000);
