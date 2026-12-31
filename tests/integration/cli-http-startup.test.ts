import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runMcpCli } from "../../src/cli/mcp";
import { beginPressurePhase } from "../../src/runtime/pressure";
import { spawnHttpMcpProcess, spawnLiveProcess } from "./support/live-process";

test.skipIf(process.platform === "win32")(
  "concurrent debug processes rotate independently under one retention quota",
  async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "ast-mcp-debug-rotate-"));
    const directory = path.join(home, "state/ast-mcp/logs");
    const env = {
      ...process.env,
      HOME: home,
      XDG_STATE_HOME: path.join(home, "state"),
    };
    const script = `
  import {openDebugLog} from "./src/runtime/debug-log";
  const log=await openDebugLog({enabled:true,segmentBytes:512,retainedBytes:8192});
  if(!log.enabled)throw new Error("debug disabled");
  console.log("ready");
  await Bun.stdin.text();
  for(let i=0;i<28;i++)log.write({event:"phase",index:i});
  await log.close();`;
    const children = [];
    try {
      for (let i = 0; i < 2; i++)
        children.push(
          spawnLiveProcess(process.execPath, ["--no-env-file", "-e", script], {
            cwd: process.cwd(),
            env,
          }),
        );
      await Promise.all(
        children.map(async (child) => {
          expect(await child.readStdoutLine()).toBe("ready");
        }),
      );
      for (const child of children) child.process.stdin.end();
      await Promise.all(
        children.map(async (child) => {
          expect(await child.waitForExit()).toBe(0);
        }),
      );
      const names = await readdir(directory);
      const pids = new Map<number, number>();
      let bytes = 0;
      for (const name of names) {
        expect(name).not.toContain(".active.");
        const body = await readFile(path.join(directory, name), "utf8");
        bytes += Buffer.byteLength(body);
        expect(Buffer.byteLength(body)).toBeLessThanOrEqual(512);
        const pid = JSON.parse(body.split("\n")[0]!).pid;
        pids.set(pid, (pids.get(pid) ?? 0) + 1);
      }
      expect(pids.size).toBe(2);
      expect(Math.min(...pids.values())).toBeGreaterThan(1);
      expect(bytes).toBeLessThanOrEqual(8192);
    } finally {
      await Promise.all(children.map((child) => child.stop()));
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "closing the direct HTTP launch releases its pressure publisher",
  async () => {
    const result = await runMcpCli(
      ["--debug", "--transport=http", "--host=127.0.0.1", "--port=0"],
      {
        openLog: async () => ({
          enabled: true,
          dropped: 0,
          write() {},
          async close() {},
        }),
      },
    );
    if (!result || typeof result === "number" || !("close" in result))
      throw new Error("Expected HTTP server");
    try {
      expect(beginPressurePhase("file_read", "read")).toBeFunction();
    } finally {
      await result.close();
    }
    expect(beginPressurePhase("file_read", "read")).toBeUndefined();
  },
);

test("starts Streamable HTTP through the stable mcp subcommand", async () => {
  const server = await spawnHttpMcpProcess(
    process.execPath,
    ["bin/ast-mcp.ts", "mcp"],
    { cwd: process.cwd() },
  );
  try {
    expect((await fetch(server.url)).status).toBe(400);
  } finally {
    await server.stop();
  }
});

test.skipIf(process.platform === "win32")(
  "stdio and supervised HTTP share no private files and drain on shutdown",
  async () => {
    const home = await mkdtemp(
      path.join(os.tmpdir(), "ast-mcp-debug-process-"),
    );
    const env = {
      ...process.env,
      HOME: home,
      XDG_STATE_HOME: path.join(home, "state"),
      XDG_CONFIG_HOME: path.join(home, "config"),
    };
    const script = path.resolve("bin/ast-mcp.ts");
    const directory = path.join(home, "state/ast-mcp/logs");
    const init = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "SECRET_MARKER", version: "1" },
      },
    };
    const call = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "file_read",
        arguments: { files: [{ filePath: path.join(home, "missing.ts") }] },
      },
    };
    const headers = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
    try {
      await mkdir(path.join(env.XDG_CONFIG_HOME, "ast-mcp"), {
        recursive: true,
      });
      await writeFile(
        path.join(env.XDG_CONFIG_HOME, "ast-mcp/ast-mcp.toml"),
        "version = 2\n[telemetry]\nenabled = false\n",
      );
      const stdio = spawnLiveProcess(
        process.execPath,
        [script, "mcp", "--debug"],
        { cwd: home, env },
      );
      try {
        stdio.process.stdin.write(JSON.stringify(init) + "\n");
        expect(JSON.parse(await stdio.readStdoutLine()).id).toBe(1);
        const http = await spawnHttpMcpProcess(
          process.execPath,
          [script, "mcp", "--debug", "--supervise"],
          { cwd: home, env },
        );
        try {
          stdio.process.stdin.write(JSON.stringify(call) + "\n");
          expect(JSON.parse(await stdio.readStdoutLine()).id).toBe(2);
          const post = (body: unknown, extra: Record<string, string> = {}) =>
            fetch(http.url, {
              method: "POST",
              headers: { ...headers, ...extra },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(3000),
            });
          const response = await post(init);
          await response.text();
          const session = response.headers.get("mcp-session-id");
          expect(session).toBeString();
          const legacy = { "mcp-session-id": session! };
          await (
            await post(
              { jsonrpc: "2.0", method: "notifications/initialized" },
              legacy,
            )
          ).text();
          expect(await (await post(call, legacy)).text()).toContain(
            '"isError":true',
          );
          const version = "2026-07-28";
          const modern = await post(
            {
              ...call,
              params: {
                ...call.params,
                _meta: {
                  "io.modelcontextprotocol/protocolVersion": version,
                  "io.modelcontextprotocol/clientInfo": init.params.clientInfo,
                  "io.modelcontextprotocol/clientCapabilities": {},
                },
              },
            },
            {
              "mcp-protocol-version": version,
              "mcp-method": "tools/call",
              "mcp-name": "file_read",
            },
          );
          expect(await modern.text()).toContain('"isError":true');
          expect(
            (await readdir(directory)).filter((name) =>
              name.endsWith(".active.ndjson"),
            ),
          ).toHaveLength(3);
          http.process.kill("SIGTERM");
          expect(await http.waitForExit()).toBe(0);
        } finally {
          await http.stop();
        }
        stdio.process.stdin.end();
        expect(await stdio.waitForExit()).toBe(0);
      } finally {
        await stdio.stop();
      }
      const files = await readdir(directory);
      expect(files).toHaveLength(3);
      const records = [];
      for (const file of files) {
        const body = await readFile(path.join(directory, file), "utf8");
        expect(body).not.toContain("SECRET_MARKER");
        const entries = body
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(entries.at(-1).event).toBe("shutdown");
        records.push(...entries);
      }
      expect(
        records.filter(
          (row) => row.event === "operation_start" && row.tool === "file_read",
        ),
      ).toHaveLength(3);
      expect(
        records.find((row) => row.event === "child_exit").heartbeat,
      ).toBeGreaterThan(0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
