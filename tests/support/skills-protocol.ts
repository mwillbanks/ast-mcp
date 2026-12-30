import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { SKILL_URI } from "../../src/skills";

export const skillsMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};
type Message = {
  id?: number;
  result?: any;
  error?: { code: number; message: string };
};
export async function exerciseSkillsRequests(
  request: (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<Message>,
) {
  const discovery = await request("server/discover");
  expect(discovery.error, JSON.stringify(discovery)).toBeUndefined();
  expect(
    discovery.result.capabilities.extensions["io.modelcontextprotocol/skills"],
  ).toEqual({});
  const entry = await request("skills/get", { uri: SKILL_URI });
  expect(entry.error, JSON.stringify(entry)).toBeUndefined();
  for (const manifest of entry.result.skill.resources) {
    const read = await request("resources/read", { uri: manifest.uri });
    expect(read.error, manifest.uri + JSON.stringify(read)).toBeUndefined();
    const bytes =
      read.result.contents[0].text !== undefined
        ? Buffer.from(read.result.contents[0].text)
        : Buffer.from(read.result.contents[0].blob, "base64");
    expect(bytes.length).toBe(manifest.size);
    expect("sha256:" + createHash("sha256").update(bytes).digest("hex")).toBe(
      manifest.digest,
    );
  }
  expect(
    (
      await request("resources/read", {
        uri: "skill://ast-mcp/%2e%2e/package.json",
      })
    ).error?.code,
  ).toBe(-32602);
  const tools = await request("tools/list");
  const patch = tools.result.tools.find(
    (tool: { name: string }) => tool.name === "file_patch",
  );
  expect(JSON.stringify(patch?.inputSchema)).toContain("unified_diff");
  expect(JSON.stringify(patch?.inputSchema)).toContain("unifiedDiff");
  expect(
    tools.result.tools.some(
      (tool: { name: string }) => tool.name === "file_read",
    ),
  ).toBeTrue();
  expect((await request("skills/list")).result.skills[0].uri).toBe(SKILL_URI);
}

export function modernHttpRequest(url: URL) {
  let id = 0;
  return async (method: string, params: Record<string, unknown> = {}) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(typeof params.uri === "string" ? { "mcp-name": params.uri } : {}),
        ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++id,
        method,
        params: { ...params, _meta: skillsMeta },
      }),
    });
    const body = await response.text();
    const lines = body
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5).trim()));
    const result = lines.at(-1) ?? JSON.parse(body);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    return result as Message;
  };
}

// Each transport uses its own storage domain on the same checkout. Finish
// the indexed write before closing the client or transferring the checkout.
export async function verifyIndexedHandoff(
  workspaceId: string,
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>,
) {
  const result = await call("index_status", {
    workspaceId,
    strictRead: true,
    maxRowsPerTable: 1,
    timeoutMs: 30_000,
  });
  expect(result, JSON.stringify(result)).toMatchObject({
    structuredContent: {
      ok: true,
      data: {
        generation: expect.stringMatching(/^generation:v1:[a-f0-9]{64}$/),
        workspace: workspaceId,
      },
    },
  });
}

export async function exerciseModernWorkspaceHttp(
  url: URL,
  fixture: string,
  storage: string,
) {
  const first = modernHttpRequest(url);
  const second = modernHttpRequest(url);
  async function call(
    request: ReturnType<typeof modernHttpRequest>,
    name: string,
    args: Record<string, unknown>,
  ) {
    const message = await request("tools/call", { name, arguments: args });
    expect(message.error, JSON.stringify(message)).toBeUndefined();
    return message.result;
  }
  const opened = await call(first, "workspace_open", {
    directory: fixture,
    storage: { kind: "explicit", path: storage },
  });
  expect(opened.isError, JSON.stringify(opened)).not.toBeTrue();
  const workspaceId = opened.structuredContent.data.workspace.workspaceId;
  const status = await call(second, "workspace_status", { workspaceId });
  expect(status.isError, JSON.stringify(status)).not.toBeTrue();
  expect(status.structuredContent?.data, JSON.stringify(status)).toBeDefined();
  expect(status.structuredContent.data.workspaces[0].workspaceId).toBe(
    workspaceId,
  );
  const anonymous = await call(second, "workspace_status", {});
  expect(anonymous.isError, JSON.stringify(anonymous)).not.toBeTrue();
  expect(
    anonymous.structuredContent?.data,
    JSON.stringify(anonymous),
  ).toBeDefined();
  expect(anonymous.structuredContent.data.workspaces).toEqual([]);
  const mapped = await call(second, "map", {
    workspaceId,
    paths: ["entry.ts"],
  });
  expect(mapped.isError, JSON.stringify(mapped)).not.toBeTrue();
  expect(JSON.stringify(mapped)).toContain("publish");
  const indexed = await call(first, "index", { workspaceId, action: "build" });
  expect(indexed.isError, JSON.stringify(indexed)).not.toBeTrue();
  const retrieved = await call(second, "retrieve", {
    workspaceId,
    query: "publish",
    semantic: false,
  });
  expect(retrieved.isError, JSON.stringify(retrieved)).not.toBeTrue();
  expect(retrieved.structuredContent.data.results.length).toBeGreaterThan(0);
  const hashed = await call(second, "file_hash", {
    workspaceId,
    filePaths: ["modern.txt"],
  });
  const hashedOutcome = hashed.structuredContent.data.files[0];
  expect(hashedOutcome.status).toBe("fulfilled");
  const sha = hashedOutcome.value.sha256;
  const file = (expectedSha256: string) => ({
    "modern.txt": {
      expectedSha256,
      patchStrategy: "unified_diff",
      unifiedDiff: "@@ -1,2 +1,2 @@\n a\n-b\n+B\n",
    },
  });
  const stale = await call(first, "file_patch", {
    workspaceId,
    files: file("0".repeat(64)),
  });
  expect(stale.isError).toBeTrue();
  expect(stale.structuredContent).toMatchObject({
    ok: false,
    error: { code: "stale_hash" },
  });
  const recovered = await call(second, "file_hash", {
    workspaceId,
    filePaths: ["modern.txt"],
  });
  expect(recovered.structuredContent.data.files[0].status).toBe("fulfilled");
  expect(recovered.structuredContent.data.files[0].value.sha256).toBe(sha);
  const patched = await call(first, "file_patch", {
    workspaceId,
    files: file(sha),
  });
  expect(patched.isError, JSON.stringify(patched)).not.toBeTrue();
  expect(await readFile(path.join(fixture, "modern.txt"))).toEqual(
    Buffer.from("prefix\na\nB\n"),
  );
  const edited = await call(second, "workspace_status", { workspaceId });
  expect(edited.isError, JSON.stringify(edited)).not.toBeTrue();
  const before = opened.structuredContent.data.workspace;
  const after = edited.structuredContent.data.workspaces[0];
  expect(after.workspaceId).toBe(before.workspaceId);
  expect(after.generationWorkspaceId).not.toBe(before.generationWorkspaceId);
  await verifyIndexedHandoff(workspaceId, (name, args) =>
    call(second, name, args),
  );
  expect((await second("skills/list")).result.skills[0].uri).toBe(SKILL_URI);
}

export async function exerciseSkillsHttp(url: URL) {
  await exerciseSkillsRequests(modernHttpRequest(url));
  const malformed = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "skills/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 9999,
      method: "skills/list",
      params: {
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
      },
    }),
  });
  expect(malformed.status).toBe(400);
  expect(((await malformed.json()) as Message).error?.code).toBe(-32602);
}
