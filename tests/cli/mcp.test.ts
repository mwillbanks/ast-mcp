import { expect, test } from "bun:test";

import { getCliHelp, runCli } from "../../src/cli";
import { runMcpCli } from "../../src/cli/mcp";
import { beginPressurePhase } from "../../src/runtime/pressure";

test("operator debug is an explicit launch flag only", async () => {
  expect(getCliHelp("mcp")).toContain("--debug");
  const flags: boolean[] = [];
  for (const args of [[], ["--debug"]])
    await runMcpCli(args, {
      stdio: async (debug) => {
        flags.push(debug);
      },
    });
  expect(flags).toEqual([false, true]);
  await runMcpCli(["--transport=http", "--debug"], {
    http: async ({ debug }) => {
      expect(debug).toBe(true);
      return { url: new URL("http://localhost") };
    },
  });
  await expect(runMcpCli(["--debug=true"])).rejects.toThrow("Unknown option");
});

test("failed supervisor startup logs before shutdown and pressure is disposed after failure", async () => {
  const records: string[] = [];
  const debug = {
    enabled: true,
    dropped: 0,
    write: (record: { event: string }) => records.push(record.event),
    async close() {
      records.push("shutdown");
    },
  };
  for (const supervise of [true, false]) {
    const fail = async () => {
      throw new Error("startup");
    };
    await expect(
      runMcpCli(
        ["--debug", "--transport=http", ...(supervise ? ["--supervise"] : [])],
        { openLog: async () => debug, http: fail, supervise: fail },
      ),
    ).rejects.toThrow("startup");
    expect(records.splice(0)).toEqual(["failure", "shutdown"]);
    expect(beginPressurePhase("file_read", "read")).toBeUndefined();
  }
});

test("validates MCP transport arguments", async () => {
  await expect(runMcpCli(["--transport", "invalid"])).rejects.toThrow(
    "expected stdio or http",
  );
  await expect(runMcpCli(["--host", "127.0.0.1"])).rejects.toThrow(
    "require --transport http",
  );
  await expect(
    runMcpCli(["--transport", "http", "--port", "70000"]),
  ).rejects.toThrow("1 through 65535");
  const ephemeral = await runMcpCli(["--transport", "http", "--port", "0"], {
    http: async (options) => ({ url: new URL(`http://x:${options.port}`) }),
  });
  expect(typeof ephemeral !== "number" && ephemeral?.url.port).toBe("0");
});

test("supervision is explicit, HTTP only, and propagates a numeric exit status", async () => {
  expect(getCliHelp("mcp")).toContain("--supervise");
  await expect(runMcpCli(["--supervise"])).rejects.toThrow(
    "require --transport http",
  );
  const status = await runCli(
    ["mcp", "--transport=http", "--port=0", "--supervise"],
    {
      mcp: async (args) => {
        const result = await runMcpCli(args, {
          supervise: async (options) => {
            expect(options.port).toBe(0);
            return 9;
          },
        });
        return typeof result === "number" ? result : undefined;
      },
      config: async () => {},
      hook: async () => 0,
      installer: async () => {},
    },
  );
  expect(status).toBe(9);
});
