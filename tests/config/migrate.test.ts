import { expect, test } from "bun:test";

import { migrateConfigSource } from "../../src/config/migrate";

test("migration of plain v1 config adds no formatting section", () => {
  const result = migrateConfigSource("version = 1\n", "/project/ast-mcp.toml");
  const parsed = Bun.TOML.parse(result.source) as Record<string, unknown>;
  expect(parsed.formatting).toBeUndefined();
  expect(result.warnings).toEqual([]);
});

test("migration strips removed formatting config and warns", () => {
  const result = migrateConfigSource(
    'version = 1\n[formatting]\nenabled = true\nfallback = "dprint"\n[[formatting.formatters]]\ncommand = "dprint"\nextensions = [".ts"]\n[dependencies]\ndprint_binary = "./bin/dprint"\n',
    "/project/ast-mcp.toml",
  );
  const parsed = Bun.TOML.parse(result.source) as Record<string, unknown>;
  expect(parsed.formatting).toBeUndefined();
  expect(parsed.dependencies).toBeUndefined();
  expect(result.source).not.toContain("dprint");
  expect(result.warnings.join(" ")).toContain(
    "Removed formatting configuration",
  );
});
