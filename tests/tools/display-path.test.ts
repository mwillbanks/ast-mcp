import { describe, expect, test } from "bun:test";

import { displayPath } from "../../src/tools/code-intelligence.ts";

describe("displayPath", () => {
  test("prefers the checkout root over an unrelated launch root", () => {
    expect(displayPath("/tmp/srv", "/repo/src/a.ts", "/repo")).toBe("src/a.ts");
  });

  test("falls back to the request root when no checkout root is given", () => {
    expect(displayPath("/repo", "/repo/src/a.ts")).toBe("src/a.ts");
  });

  test("falls back to the absolute path outside both roots", () => {
    expect(displayPath("/tmp/srv", "/elsewhere/a.ts", "/repo")).toBe(
      "/elsewhere/a.ts",
    );
    expect(displayPath("/tmp/srv", "/elsewhere/a.ts")).toBe("/elsewhere/a.ts");
  });

  test("never emits ../ segments for cwd-unrelated roots", () => {
    const results = [
      displayPath("/tmp/srv", "/repo/src/a.ts", "/repo"),
      displayPath("/tmp/srv", "/repo/src/a.ts"),
      displayPath("/tmp/srv", "/elsewhere/a.ts", "/repo"),
      displayPath("/repo/src", "/repo/other/b.ts", "/repo"),
      displayPath("/repo", "/repo2/a.ts", "/repo"),
    ];
    for (const result of results) {
      expect(result.startsWith("../")).toBe(false);
      expect(result).not.toContain("/../");
      expect(result).not.toBe("..");
    }
  });
});
