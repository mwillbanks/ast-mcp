import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { startHttpServer } from "../../src/http";
import * as mutation from "../../src/intelligence/mutation/lifecycle";
import type { LocalRecord } from "../../src/runtime/debug-log";
import { enableRuntimePressure } from "../../src/runtime/pressure";
import { httpRequestSignal } from "../../src/tools/configured";
import { deferred } from "../support/mock-time";
import { removeTempDirectory } from "../support/temp-directory";
import { spawnHttpMcpProcess } from "./support/live-process";

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

test("live HTTP batch carries file tools and suppresses notifications", async () => {
  const root = path.resolve(import.meta.dir, "../..");
  const folder = await mkdtemp(path.join(root, ".tmp-http-batch-"));
  const readable = path.join(folder, "readable.txt");
  const notes = path.join(folder, "notes.md");
  const created = path.join(folder, "created.txt");
  const readableContent = "read me\n";
  const notesContent = "alpha\nbeta\n";
  await Promise.all([
    writeFile(readable, readableContent),
    writeFile(notes, notesContent),
  ]);

  const server = await spawnHttpMcpProcess(
    process.execPath,
    [path.resolve(root, "bin/ast-mcp.ts"), "mcp"],
    { cwd: root },
  );

  try {
    const initialized = await fetch(server.url, {
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name: "http-batch-tools-test", version: "1.0.0" },
          protocolVersion: "2025-06-18",
        },
      }),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      method: "POST",
    });

    expect(initialized.status).toBe(200);
    const sessionId = initialized.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();

    const response = await fetch(server.url, {
      body: JSON.stringify([
        {
          jsonrpc: "2.0",
          method: "notifications/initialized",
          params: {},
        },
        {
          id: 2,
          jsonrpc: "2.0",
          method: "tools/call",
          params: {
            arguments: { files: { [created]: { content: "created\n" } } },
            name: "file_write",
          },
        },
        {
          id: 3,
          jsonrpc: "2.0",
          method: "tools/call",
          params: {
            arguments: {
              files: [{ filePath: readable, lines: [0, 2] }],
            },
            name: "file_read",
          },
        },
        {
          id: 4,
          jsonrpc: "2.0",
          method: "tools/call",
          params: {
            arguments: { filePaths: [readable] },
            name: "file_hash",
          },
        },
        {
          id: 5,
          jsonrpc: "2.0",
          method: "tools/call",
          params: {
            arguments: {
              files: {
                [notes]: {
                  aiderBlocks: [
                    { replace: "one", search: "alpha" },
                    { replace: "two", search: "beta" },
                  ],
                  expectedSha256: sha256(notesContent),
                  patchStrategy: "aider_block",
                },
              },
            },
            name: "file_patch",
          },
        },
      ]),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": sessionId as string,
      },
      method: "POST",
    });

    expect(response.status).toBe(200);
    const messages = (await response.text())
      .split("\n")
      .filter((line) => line.startsWith("data: ") && line.length > 6)
      .map((line) => JSON.parse(line.slice(6))) as Array<{
      id: number;
      result?: { isError?: boolean };
    }>;
    expect(messages.map((message) => message.id).sort()).toEqual([2, 3, 4, 5]);
    expect(
      messages.filter((message) => message.result?.isError === true),
    ).toEqual([]);
    expect(await readFile(created, "utf8")).toBe("created\n");
    expect(await readFile(notes, "utf8")).toBe("one\ntwo\n");
  } finally {
    await server.stop();
    await removeTempDirectory(folder);
  }
});

const httpHeaders = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
};

async function initializeLegacy(url: URL) {
  const init = await fetch(url, {
    method: "POST",
    headers: httpHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "publication", version: "1" },
      },
    }),
  });
  await init.text();
  const session = init.headers.get("mcp-session-id");
  if (!session) throw new Error("No HTTP session");
  const headers = { ...httpHeaders, "mcp-session-id": session };
  await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }),
  });
  return headers;
}

async function openClient(url: URL, era: string) {
  const legacy = era === "legacy" ? await initializeLegacy(url) : undefined;
  const _meta = legacy
    ? undefined
    : {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": {
          name: "publication",
          version: "1",
        },
        "io.modelcontextprotocol/clientCapabilities": {},
      };
  let id = 1;
  return async (name: string, args: object, signal?: AbortSignal) => {
    const response = await fetch(url, {
      method: "POST",
      headers: legacy ?? {
        ...httpHeaders,
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      signal,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++id,
        method: "tools/call",
        params: { name, arguments: args, _meta },
      }),
    });
    const frame = (await response.text())
      .split("\n")
      .find((line) => line.startsWith("data: {"));
    if (!frame) throw new Error("Missing terminal reply");
    return JSON.parse(frame.slice(6)).result;
  };
}

test("legacy and modern HTTP respect saved two-strategy policies", async () => {
  const root = path.resolve(import.meta.dir, "../..");
  const folder = await mkdtemp(path.join(root, ".tmp-unified-policy-"));
  const file = path.join(folder, "example.txt");
  const source = "a\nb\n";
  try {
    await writeFile(file, source);
    await writeFile(
      path.join(folder, "ast-mcp.toml"),
      'version = 2\n[files.patch]\nstrategies = ["ast", "aider_block"]\n[[paths]]\nid = "workspace"\npath = "."\npolicies = { read = "allow", write = "allow" }\n',
    );
    const server = await spawnHttpMcpProcess(
      process.execPath,
      [path.resolve(root, "bin/ast-mcp.ts"), "mcp"],
      { cwd: folder },
    );
    try {
      for (const era of ["legacy", "modern"]) {
        const call = await openClient(server.url, era);
        const caps = await call("file_capabilities", { filePaths: [file] });
        expect(caps.structuredContent).toMatchObject({
          ok: true,
          data: {
            files: [
              {
                status: "fulfilled",
                value: {
                  intrinsic: { patch: ["aider_block", "unified_diff"] },
                  effective: { patch: ["aider_block"] },
                },
              },
            ],
          },
        });
        const result = await call("file_patch", {
          files: {
            [file]: {
              expectedSha256: sha256(source),
              patchStrategy: "unified_diff",
              unifiedDiff: "@@ -1,2 +1,2 @@\n a\n-b\n+B\n",
            },
          },
        });
        expect(result.structuredContent).toMatchObject({
          ok: false,
          error: { code: "patch_strategy_unavailable" },
        });
        expect(await readFile(file, "utf8")).toBe(source);
      }
    } finally {
      await server.stop();
    }
  } finally {
    await removeTempDirectory(folder);
  }
});

test.each([
  ["legacy", "before", "original"],
  ["legacy", "after", "candidate"],
  ["legacy", "after", "absent"],
  ["legacy", "after", "third-party"],
  ["modern", "before", "original"],
  ["modern", "after", "candidate"],
] as const)(
  "%s disconnect %s publication never replays a guarded patch when restart finds %s",
  async (era, boundary, state) => {
    const folder = await mkdtemp(
      path.join(import.meta.dir, ".tmp-lost-reply-"),
    );
    const file = path.join(folder, "target.txt");
    const peer = path.join(folder, "peer.txt");
    const original = "original\n";
    const candidate = "candidate\n";
    const expectedSha256 = sha256(original);
    const reached = deferred();
    const release = deferred();
    const disconnected = deferred();
    // Modern HTTP suppresses the terminal frame when its request is aborted.
    const terminalPhase = era === "modern" ? "dispatch" : "reply";
    const settled = deferred();
    const controller = new AbortController();
    const binding = { host: "127.0.0.1", port: 0 };
    const records: LocalRecord[] = [];
    const debug = {
      enabled: true,
      dropped: 0,
      write(record: LocalRecord) {
        records.push(record);
      },
      async close() {},
    };
    let server = await startHttpServer({ ...binding, debug });
    const begin = mutation.beginMutation;
    const complete = mutation.completeMutation;
    const start = spyOn(mutation, "beginMutation").mockImplementation(
      async (plan) => {
        await begin(plan);
        const signal = httpRequestSignal.getStore();
        if (!signal) throw new Error("Missing HTTP request signal");
        signal.addEventListener("abort", () => disconnected.resolve(), {
          once: true,
        });
        if (boundary === "before") {
          reached.resolve();
          await release.promise;
        }
      },
    );
    const end = spyOn(mutation, "completeMutation").mockImplementation(
      async (...args) => {
        const result = await complete(...args);
        if (boundary === "after") {
          reached.resolve();
          await release.promise;
        }
        return result;
      },
    );
    const replacements = spyOn(mutation, "recordMutationCommit");
    const pressure = enableRuntimePressure(
      (sample) => {
        if (
          controller.signal.aborted &&
          sample.phase === terminalPhase &&
          sample.outcome !== "start"
        )
          settled.resolve();
      },
      undefined,
      undefined,
      debug,
    );
    try {
      await writeFile(file, original);
      await writeFile(peer, "peer\n");
      const url = new URL("/mcp", server.url);
      const writer = await openClient(url, era);
      const reader = await openClient(url, era);
      const preview = await writer("file_patch", {
        files: {
          [file]: {
            expectedSha256,
            preview: true,
            patchStrategy: "aider_block",
            aiderBlocks: [{ search: "original", replace: "candidate" }],
          },
        },
      });
      expect(preview.isError).not.toBeTrue();
      const [entry] = Object.values<{ previewReceipt: string }>(
        preview.structuredContent.data.files,
      );
      const previewReceipt = entry!.previewReceipt;
      expect(previewReceipt).toBeString();
      const patch = { files: { [file]: { expectedSha256, previewReceipt } } };
      const pending = writer("file_patch", patch, controller.signal).catch(
        (error: unknown) => error,
      );
      await Promise.race([
        reached.promise,
        pending.then((result) => {
          throw new Error("Missed publication gate: " + JSON.stringify(result));
        }),
      ]);
      expect(await readFile(file, "utf8")).toBe(
        boundary === "before" ? original : candidate,
      );
      const read = await reader("file_read", { files: [{ filePath: peer }] });
      expect(read.structuredContent.data.files).toMatchObject([
        { status: "fulfilled", value: { content: "peer\n" } },
      ]);
      controller.abort();
      await disconnected.promise;
      release.resolve();
      await pending;
      await settled.promise;
      expect(pressure.snapshot().at(-1)).toMatchObject({
        phase: terminalPhase,
        outcome: "disconnected",
        active: 0,
      });
      expect(
        pressure.snapshot().filter((sample) => sample.phase === "commit"),
      ).toMatchObject([
        { outcome: "start" },
        { outcome: boundary === "before" ? "rejected" : "committed" },
      ]);
      expect(replacements).toHaveBeenCalledTimes(boundary === "before" ? 0 : 1);
      await server.close();
      const commit = records.find(
        (row) =>
          row.progress?.phase === "commit" && row.progress.outcome === "start",
      );
      expect(commit?.operation).toBeString();
      expect(records).toContainEqual(
        expect.objectContaining({
          event: "phase",
          operation: commit!.operation,
          progress: expect.objectContaining({
            phase: "commit",
            outcome: boundary === "before" ? "rejected" : "committed",
          }),
        }),
      );
      expect(
        records.some(
          (row) =>
            row.event === "disconnect" && row.progress?.phase === terminalPhase,
        ),
      ).toBe(true);
      expect(JSON.stringify(records)).not.toContain(previewReceipt);
      if (state === "absent") await unlink(file);
      if (state === "third-party") await writeFile(file, "other edit\n");
      server = await startHttpServer(binding);
      const reconnect = await openClient(new URL("/mcp", server.url), era);
      const observed = await reconnect("file_hash", {
        filePaths: [file, peer],
      });
      const expected =
        state === "original"
          ? original
          : state === "candidate"
            ? candidate
            : "other edit\n";
      expect(observed.structuredContent.data.files).toMatchObject([
        state === "absent"
          ? { status: "rejected", error: { code: "ENOENT" } }
          : { status: "fulfilled", value: { sha256: sha256(expected) } },
        { status: "fulfilled", value: { sha256: sha256("peer\n") } },
      ]);
      const stale = await reconnect("file_patch", patch);
      expect(stale.isError).toBeTrue();
      // Source inspection precedes receipt lookup after reconnect.
      expect(stale.structuredContent.error.code).toBe(
        state === "absent" ? "file_not_found" : "preview_receipt_unknown",
      );
      if (state === "absent") {
        await expect(readFile(file, "utf8")).rejects.toMatchObject({
          code: "ENOENT",
        });
      } else expect(await readFile(file, "utf8")).toBe(expected);
      expect(replacements).toHaveBeenCalledTimes(boundary === "before" ? 0 : 1);
      if (state === "original") {
        const fresh = await reconnect("file_patch", {
          files: {
            [file]: {
              expectedSha256,
              patchStrategy: "aider_block",
              aiderBlocks: [{ search: "original", replace: "candidate" }],
            },
          },
        });
        expect(fresh.isError).not.toBeTrue();
        expect(await readFile(file, "utf8")).toBe(candidate);
      }
    } finally {
      release.resolve();
      controller.abort();
      await server.close();
      pressure.close();
      replacements.mockRestore();
      end.mockRestore();
      start.mockRestore();
      await removeTempDirectory(folder);
    }
  },
);
