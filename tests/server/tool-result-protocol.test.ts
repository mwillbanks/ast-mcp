import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { InMemoryTransport } from "@modelcontextprotocol/server";

import { clearConfigCache } from "../../src/config";
import { configRegistry } from "../../src/config/registry";
import { negotiatedToolResult } from "../../src/helpers/mcp-schema";
import { createServer } from "../../src/server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function callFileHash(protocolVersion: string, listTools = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-result-era-"));
  await mkdir(path.join(root, ".git"));
  await writeFile(
    path.join(root, "ast-mcp.toml"),
    'version = 2\n[safety]\nfilesystem = "unrestricted"\n[formatting]\nenabled = false\n',
  );
  await writeFile(path.join(root, "value.txt"), "value\n");
  const previous = {
    APPDATA: process.env.APPDATA,
    AST_MCP_PROJECT_ROOT: process.env.AST_MCP_PROJECT_ROOT,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  };
  process.env.APPDATA = root;
  process.env.AST_MCP_PROJECT_ROOT = root;
  process.env.XDG_CONFIG_HOME = root;
  clearConfigCache();
  const server = createServer(
    {},
    { globalEnabled: async () => false },
    {},
    { transport: "stdio" },
  );
  cleanups.push(async () => {
    await server.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearConfigCache();
    configRegistry.close();
    await rm(root, { force: true, recursive: true });
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (message: unknown) => void>();
  clientTransport.onmessage = (message) => {
    if ("id" in message && typeof message.id === "number")
      pending.get(message.id)?.(message);
  };
  await server.connect(serverTransport);
  await clientTransport.start();
  const request = async (id: number, method: string, params: unknown) => {
    const response = new Promise<any>((resolve) => pending.set(id, resolve));
    await clientTransport.send({ id, jsonrpc: "2.0", method, params } as never);
    const message = await response;
    expect(message.error, JSON.stringify(message)).toBeUndefined();
    return message.result;
  };
  const initialized = await request(1, "initialize", {
    capabilities: {},
    clientInfo: { name: "era-client", version: "test" },
    protocolVersion,
  });
  expect(initialized.protocolVersion).toBe(protocolVersion);
  await clientTransport.send({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  } as never);
  if (listTools) return request(2, "tools/list", {});
  return request(2, "tools/call", {
    arguments: { filePaths: [path.join(root, "value.txt")] },
    name: "file_hash",
  });
}

test("structured-content clients receive one structured payload", async () => {
  const result = await callFileHash("2025-11-25");
  expect(result.content).toEqual([]);
  expect(result.structuredContent).toMatchObject({
    data: { files: [{ status: "fulfilled", value: { size: 6 } }] },
    ok: true,
  });
});

test("pre-structured-content clients receive one text payload", async () => {
  const result = await callFileHash("2025-03-26");
  expect(result.structuredContent).toBeUndefined();
  expect(result.content).toHaveLength(1);
  expect(JSON.parse(result.content[0].text)).toMatchObject({
    files: [{ status: "fulfilled", value: { size: 6 } }],
  });
});

test("tools/list advertises outputSchema only to structured-content clients", async () => {
  const legacy = await callFileHash("2025-03-26", true);
  expect(legacy.tools.length).toBeGreaterThan(0);
  for (const tool of legacy.tools) expect(tool.outputSchema).toBeUndefined();
  const modern = await callFileHash("2025-11-25", true);
  expect(
    modern.tools.find((tool: { name: string }) => tool.name === "file_hash")
      .outputSchema,
  ).toBeDefined();
});

test("unknown protocol revisions keep both payloads and non-text content survives", () => {
  const both = {
    content: [{ text: "{}", type: "text" }],
    structuredContent: { ok: true },
  };
  expect(negotiatedToolResult(both, undefined)).toBe(both);
  const image = { data: "AA==", mimeType: "image/png", type: "image" };
  expect(
    negotiatedToolResult(
      { content: [{ text: "{}", type: "text" }, image], structuredContent: {} },
      "2026-07-28",
    ).content,
  ).toEqual([image]);
  const textOnly = { content: [{ text: "plain", type: "text" }] };
  expect(negotiatedToolResult(textOnly, "2025-11-25")).toBe(textOnly);
});

test("error results keep text and structured payloads on structured-content revisions", () => {
  const failure = {
    content: [{ text: '{"error":"stale"}', type: "text" }],
    isError: true,
    structuredContent: { error: "stale", ok: false },
  };
  expect(negotiatedToolResult(failure, "2025-11-25")).toBe(failure);
  expect(
    negotiatedToolResult(failure, "2025-03-26").structuredContent,
  ).toBeUndefined();
});
