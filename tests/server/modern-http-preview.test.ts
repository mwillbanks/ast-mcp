import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createMcpHandler } from "@modelcontextprotocol/server";

import { clearConfigCache } from "../../src/config";
import { configRegistry } from "../../src/config/registry";
import { toolSuccess } from "../../src/helpers/mcp-schema";
import { WorkspaceRegistry } from "../../src/intelligence/workspace/index.ts";
import { clearSessionApprovals } from "../../src/runtime/approval";
import { Telemetry } from "../../src/runtime/telemetry";
import { createServer } from "../../src/server";
import { createIntelligenceToolService } from "../../src/tools/intelligence.ts";

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

test.each(["json", "sse"] as const)(
  "modern %s delivers one complete structured result without rendering text",
  async (responseMode) => {
    let renders = 0;
    const handler = createMcpHandler(
      () => {
        const server = createServer({}, { globalEnabled: async () => false });
        server.registerTool("projection", {}, async () =>
          toolSuccess({ marker: "complete" }, () => {
            renders++;
            return "unused";
          }),
        );
        return server;
      },
      { legacy: "reject", responseMode },
    );
    const request = (id: number) =>
      handler.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": "2026-07-28",
            "Mcp-Method": "tools/call",
            "Mcp-Name": "projection",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: {
              name: "projection",
              arguments: {},
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientInfo": {
                  name: "reader",
                  version: "1",
                },
                "io.modelcontextprotocol/clientCapabilities": {},
              },
            },
          }),
        }),
      );
    try {
      const unread = await request(1);
      const peer = await request(2);
      for (const [id, response] of [
        [2, peer],
        [1, unread],
      ] as const) {
        expect(response.status).toBe(200);
        const wire = await response.text();
        const frames =
          responseMode === "json"
            ? [wire]
            : wire
                .split("\n")
                .filter((line) => line.startsWith("data: {"))
                .map((line) => line.slice(6));
        expect(frames).toHaveLength(1);
        expect(JSON.parse(frames[0]!)).toMatchObject({
          id,
          result: {
            structuredContent: { ok: true, data: { marker: "complete" } },
            content: [],
          },
        });
      }
      expect(renders).toBe(0);
    } finally {
      await handler.close();
    }
  },
);

test("modern HTTP preview receipt commits across per-request servers", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-modern-preview-"));
  const file = path.join(root, "value.txt");
  const original = "value = 1\n";
  await writeFile(file, original);
  await writeFile(
    path.join(root, "ast-mcp.toml"),
    'version = 2\n[safety]\nfilesystem = "unrestricted"\n[[paths]]\nid = "workspace"\npath = "."\npolicies = { read = "allow", write = "allow" }\n',
  );
  const old = {
    APPDATA: process.env.APPDATA,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    AST_MCP_PROJECT_ROOT: process.env.AST_MCP_PROJECT_ROOT,
  };
  process.env.APPDATA = root;
  process.env.XDG_CONFIG_HOME = root;
  process.env.AST_MCP_PROJECT_ROOT = root;
  clearConfigCache();

  // Mirror modernHttpHandler: one registry, intelligence service, telemetry
  // client, and receipt identity shared by every per-request server.
  const workspaceRegistry = new WorkspaceRegistry();
  const intelligence = createIntelligenceToolService({});
  const telemetry = new Telemetry({ globalEnabled: async () => false });
  const receiptServerId = crypto.randomUUID();
  const intelligenceClose = spyOn(intelligence, "close");
  const telemetryClose = spyOn(telemetry, "close");
  const servers: ReturnType<typeof createServer>[] = [];
  const handler = createMcpHandler(
    () => {
      const server = createServer(
        {},
        {},
        { workspaceRegistry, requestScoped: true },
        { transport: "http", intelligence, telemetry, receiptServerId },
      );
      servers.push(server);
      return server;
    },
    { legacy: "reject", responseMode: "json" },
  );
  const call = async (args: Record<string, unknown>) => {
    const response = await handler.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": "file_patch",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "file_patch",
            arguments: args,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": {
                name: "modern-preview-test",
                version: "test",
              },
              "io.modelcontextprotocol/clientCapabilities": {
                elicitation: { form: {} },
              },
            },
          },
        }),
      }),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    return ((await response.json()) as any).result;
  };
  const fileResult = (result: any) =>
    Object.values(result.structuredContent.data.files)[0] as Record<
      string,
      unknown
    >;
  try {
    const expectedSha256 = sha256(original);
    const preview = await call({
      files: {
        [file]: {
          aiderBlocks: [{ search: "value = 1", replace: "value = 2" }],
          expectedSha256,
          patchStrategy: "aider_block",
          preview: true,
        },
      },
    });
    expect(preview.isError).not.toBeTrue();
    const previewResult = fileResult(preview);
    expect(previewResult.preview).toBeTrue();
    const previewReceipt = previewResult.previewReceipt as string;
    expect(typeof previewReceipt).toBe("string");
    expect(await readFile(file, "utf8")).toBe(original);

    const committed = await call({
      files: { [file]: { expectedSha256, previewReceipt } },
    });
    expect(committed.isError).not.toBeTrue();
    const committedResult = fileResult(committed);
    expect(committedResult.receiptCommitted).toBeTrue();
    expect(committedResult.sha256).toBe(sha256("value = 2\n"));
    expect(await readFile(file, "utf8")).toBe("value = 2\n");

    // Each request ran on its own server, yet neither close touched the
    // shared services.
    expect(new Set(servers).size).toBeGreaterThanOrEqual(2);
    expect(intelligenceClose).not.toHaveBeenCalled();
    expect(telemetryClose).not.toHaveBeenCalled();
  } finally {
    await handler.close();
    await Promise.all(servers.map((server) => server.close()));
    expect(intelligenceClose).not.toHaveBeenCalled();
    expect(telemetryClose).not.toHaveBeenCalled();
    await intelligence.close?.();
    await telemetry.close();
    expect(intelligenceClose).toHaveBeenCalledTimes(1);
    expect(telemetryClose).toHaveBeenCalledTimes(1);
    intelligenceClose.mockRestore();
    telemetryClose.mockRestore();
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearConfigCache();
    clearSessionApprovals();
    configRegistry.close();
    await rm(root, { recursive: true, force: true });
  }
});
