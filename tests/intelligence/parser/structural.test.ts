import { expect, test } from "bun:test";

import { LanguageRegistry } from "../../../src/intelligence/parser/registry.ts";
import { rewriteStructuralMatches } from "../../../src/intelligence/parser/structural.ts";

const operation = {
  expectedMatches: 1,
  pattern: "fn($$$ARGS)",
  replacement: "wrap($$$ARGS)",
};

test("uses empty variadic captures and preserves unresolved replacement placeholders", () => {
  expect(
    rewriteStructuralMatches("fn();", "typescript", [operation]).source,
  ).toBe("wrap();");
  expect(
    rewriteStructuralMatches("fn(0);", "typescript", [
      { ...operation, replacement: "wrap($UNKNOWN)" },
    ]).source,
  ).toBe("wrap($UNKNOWN);");
});

test("matches-only rewrites preserve ranges and variadic spans without a candidate", () => {
  const source = "fn('🍋',   b); fn(2);";
  const full = rewriteStructuralMatches(source, "typescript", [
    { ...operation, expectedMatches: 2 },
  ]);
  const preview = rewriteStructuralMatches(
    source,
    "typescript",
    [{ ...operation, expectedMatches: 2 }],
    undefined,
    { output: "matches" },
  );
  expect(preview).not.toHaveProperty("source");
  expect(preview.edits).toEqual(full.edits);
  expect(preview.edits[0]!.replacement).toBe("wrap('🍋',   b)");
});

test("checks overlap before expanding and charges UTF-8 capture growth across rules", () => {
  const budget = { remaining: 4 };
  const expand = { ...operation, replacement: "fn($$$ARGS$$$ARGS)" };
  expect(() =>
    rewriteStructuralMatches(
      "fn(fn(0))",
      "typescript",
      [{ ...expand, expectedMatches: 2 }],
      undefined,
      { output: "candidate", budget },
    ),
  ).toThrow("overlap");
  const first = rewriteStructuralMatches(
    "fn('é')",
    "typescript",
    [expand],
    undefined,
    { output: "candidate", budget },
  );
  expect(first.source).toBe("fn('é''é')");
  expect(budget.remaining).toBe(0);
  expect(() =>
    rewriteStructuralMatches("fn('é')", "typescript", [expand], undefined, {
      output: "candidate",
      budget,
    }),
  ).toThrow("limit");
});

test("refuses writes with an omitted grammar, invalid count or incomplete per-match replacements", () => {
  expect(() =>
    rewriteStructuralMatches(
      "package main\n",
      "go",
      [],
      new LanguageRegistry(undefined, []),
    ),
  ).toThrow("Parser is unavailable");
  for (const expectedMatches of [-1, 1.25]) {
    expect(() =>
      rewriteStructuralMatches("fn();", "typescript", [
        { ...operation, expectedMatches },
      ]),
    ).toThrow("Expected match count must be a nonnegative integer");
  }
  expect(() =>
    rewriteStructuralMatches("fn(); fn(1);", "typescript", [
      { ...operation, expectedMatches: 2, replacement: ["wrap()"] },
    ]),
  ).toThrow("requires one replacement per match");
});
