import { describe, expect, test } from "bun:test";

import { DiffMatchPatch } from "diff-match-patch-ts";

import {
  createMatcherContext,
  applyAiderBlock,
  parseAiderBlocks,
} from "../../src/patch/aider";

describe("native TypeScript Aider cascade", () => {
  test("parses fenced SEARCH/REPLACE blocks", () => {
    expect(
      parseAiderBlocks(
        "src/a.ts\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> CONTENT",
      ),
    ).toEqual([{ filename: "src/a.ts", replace: "new", search: "old" }]);
    expect(() => parseAiderBlocks("<<<<<<< SEARCH\nold")).toThrow(
      "unterminated",
    );
  });
  test("repairs uniform indentation shifts", () => {
    const result = applyAiderBlock(
      "function x() {\n  one()\n  two()\n}",
      "    one()\n    two()",
      "  changed()",
    );
    expect(result.method).toBe("relative-indentation");
    expect(result.content).toContain("changed()");
  });
  test("uses diff-match-patch as the final native tier", () => {
    const result = applyAiderBlock(
      "const importantValue = 1;\n",
      "const importantValu = 1;",
      "const importantValue = 2;",
    );
    expect(result.method).toBe("diff-match-patch");
    expect(result.content).toContain("importantValue = 2");
  });
  test("fuzzy matching supports SEARCH blocks longer than DMP Match_MaxBits", () => {
    const prefix = "header line\n".repeat(20);
    const result = applyAiderBlock(
      `${prefix}const longTargetValueWithManyCharacters = 1;\n`,
      "const longTargetValueWithManyCharacter = 1;",
      "const longTargetValueWithManyCharacters = 2;",
    );
    expect(result.method).toBe("diff-match-patch");
    expect(result.content).toContain("ManyCharacters = 2");
  });
  test("rejects equally plausible fuzzy locations", () => {
    const prefix = "const sharedPrefixWithMoreThanThirtyTwoCharacters";
    expect(() =>
      applyAiderBlock(
        `${prefix} = 1;\n${prefix} = 2;\n`,
        `${prefix} = 3;`,
        `${prefix} = 4;`,
      ),
    ).toThrow("ambiguous");
  });
  test("preserves dollar sequences in exact replacements", () => {
    const replacement = ["$", "$", "$", "ARGS"].join("");
    const result = applyAiderBlock("old", "old", replacement);
    expect(result.method).toBe("exact");
    expect(result.content).toBe(replacement);
  });
});

test("deduplicates repeated indentation before comparing shifted views", () => {
  const matcher = createMatcherContext();
  expect(() =>
    applyAiderBlock(
      "  }\n".repeat(240),
      "}\n" + " const value = option;\n".repeat(100),
      "done",
      matcher,
    ),
  ).toThrow("not found");
  expect(matcher.counters.shifts).toBe(1);
});

test("counts overlapping and normalized matches with bounded evidence", () => {
  for (const [content, search, count] of [
    ["aaaa", "aa", 3],
    ["x  y\n".repeat(60_000), "x y", 60_000],
  ] as const) {
    expect(() => applyAiderBlock(content, search, "done")).toThrow(
      expect.objectContaining({
        code: "aider_ambiguous",
        details: {
          matches: count,
          locations: Array.from({ length: Math.min(count, 20) }, (_, i) => ({
            line: count === 3 ? 1 : i + 1,
          })),
        },
      }),
    );
  }
});

const anchor = "a".repeat(31) + "b";
test("finds the winner after 4096 fuzzy locations and never publishes a partial winner", () => {
  const earlier = (anchor + "XXX\n").repeat(4096);
  const source = earlier + anchor + "12X";
  const matcher = createMatcherContext();
  expect(applyAiderBlock(source, anchor + "123", "done", matcher)).toEqual({
    content: earlier + "done",
    method: "diff-match-patch",
  });
  expect(matcher.counters.locations).toBe(4097);
  const controller = new AbortController();
  const cancelled = createMatcherContext(controller.signal);
  const check = cancelled.checkpoint;
  cancelled.checkpoint = () => {
    if (cancelled.counters.locations === 2) controller.abort();
    check();
  };
  expect(() =>
    applyAiderBlock(source, anchor + "123", "done", cancelled),
  ).toThrow(expect.objectContaining({ code: "aborted" }));
});

// Exhaust every feasible length, as the pre-streaming matcher did.
test("agrees with exhaustive fuzzy scoring for small suffixes", () => {
  const dmp = new DiffMatchPatch();
  const suffixes = ["", "a", "b", "aa", "ab", "ba", "bb"];
  for (const left of suffixes)
    for (const right of suffixes)
      for (const target of ["aaa", "abb", "baa"]) {
        const search = anchor + target;
        const source = anchor + left + "\n" + anchor + right;
        const scored = [0, anchor.length + left.length + 1]
          .map((index) => {
            const adjustment = Math.ceil(search.length * 0.2);
            const windows = [];
            for (
              let length = search.length - adjustment;
              length <=
              Math.min(source.length - index, search.length + adjustment);
              length++
            ) {
              const ratio =
                dmp.diff_levenshtein(
                  dmp.diff_main(search, source.slice(index, index + length)),
                ) / Math.max(length, search.length);
              windows.push({ ratio, index, length });
            }
            return windows.sort(
              (a, b) =>
                a.ratio - b.ratio ||
                Math.abs(a.length - search.length) -
                  Math.abs(b.length - search.length),
            )[0];
          })
          .sort((a, b) => a.ratio - b.ratio);
        const [best, other] = scored;
        if (best.ratio === other.ratio)
          expect(() => applyAiderBlock(source, search, "!")).toThrow(
            "ambiguous",
          );
        else
          expect(applyAiderBlock(source, search, "!").content).toBe(
            source.slice(0, best.index) +
              "!" +
              source.slice(best.index + best.length),
          );
      }
});

test("shifted views preserve blank lines and mid-line substring starts", () => {
  expect(
    applyAiderBlock(
      "header\n  one\n  two\nend",
      "\n    one\n    two",
      "\nchanged",
    ),
  ).toEqual({
    content: "header\nchanged\nend",
    method: "relative-indentation",
  });
  expect(
    applyAiderBlock("  one\nother  one\n  two", "    one\n    two", "!"),
  ).toEqual({ content: "  one\nother!", method: "relative-indentation" });
  expect(() =>
    applyAiderBlock(
      "  one\n  two\n    one\n    two",
      "      one\n      two",
      "!",
    ),
  ).toThrow(
    expect.objectContaining({
      code: "aider_ambiguous",
      details: { matches: 2, locations: [{ line: 1 }, { line: 3 }] },
    }),
  );
});

test("keeps bounded evidence for equal fuzzy scores", () => {
  expect(() =>
    applyAiderBlock((anchor + "XX\n").repeat(30), anchor + "XY", "!"),
  ).toThrow(
    expect.objectContaining({
      code: "aider_ambiguous",
      details: {
        matches: 30,
        locations: Array.from({ length: 20 }, (_, i) => ({ line: i + 1 })),
      },
    }),
  );
});
