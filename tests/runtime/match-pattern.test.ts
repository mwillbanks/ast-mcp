import { expect, test } from "bun:test";

import { compileLineMatcher } from "../../src/runtime/match-pattern.ts";

function invalidPatternError(fn: () => unknown): Error & {
  code: string;
  retryable: boolean;
  suggestedNextCall: string;
} {
  try {
    fn();
  } catch (error) {
    return error as Error & {
      code: string;
      retryable: boolean;
      suggestedNextCall: string;
    };
  }
  throw new Error("expected compileLineMatcher to throw");
}

test("literal mode (sensitive) advances by needle length, in order", () => {
  expect(compileLineMatcher({ pattern: "aa" }).find("aaaaa")).toEqual([0, 2]);
  expect(
    compileLineMatcher({ pattern: "needle" }).find("a needle and needle"),
  ).toEqual([2, 13]);
  expect(compileLineMatcher({ pattern: "x" }).find("abc")).toEqual([]);
  expect(compileLineMatcher({ pattern: "x" }).find("")).toEqual([]);
});

test("literal mode defaults to case-sensitive", () => {
  expect(compileLineMatcher({ pattern: "Ab" }).find("ab Ab AB")).toEqual([3]);
  expect(
    compileLineMatcher({ pattern: "abc", regex: true }).find("ABC abc"),
  ).toEqual([4]);
});

test("literal mode (insensitive) treats regex metacharacters literally", () => {
  expect(
    compileLineMatcher({ pattern: "a.b", caseSensitive: false }).find(
      "A.B a.b axb",
    ),
  ).toEqual([0, 4]);
  expect(
    compileLineMatcher({ pattern: "C++", caseSensitive: false }).find(
      "c++ C++ c--",
    ),
  ).toEqual([0, 4]);
  expect(
    compileLineMatcher({ pattern: "(a)[b]", caseSensitive: false }).find(
      "(A)[B] x (a)[b]",
    ),
  ).toEqual([0, 9]);
});

test("regex mode honors caseSensitive:false and resets lastIndex per find", () => {
  const matcher = compileLineMatcher({
    caseSensitive: false,
    pattern: "abc",
    regex: true,
  });
  expect(matcher.find("ABC abc AbC")).toEqual([0, 4, 8]);
  expect(matcher.find("ABC abc AbC")).toEqual([0, 4, 8]);
});

test("regex mode returns global hit indices in ascending order", () => {
  expect(
    compileLineMatcher({ pattern: "\\d+", regex: true }).find("a12 b3 c456"),
  ).toEqual([1, 5, 8]);
  expect(
    compileLineMatcher({ pattern: "cat|dog", regex: true }).find(
      "dog cat bird",
    ),
  ).toEqual([0, 4]);
});

test("regex mode advances past zero-width hits instead of stalling", () => {
  expect(
    compileLineMatcher({ pattern: "x*", regex: true }).find("abx"),
  ).toEqual([0, 1, 2, 3]);
  expect(
    compileLineMatcher({ pattern: "(?=b)", regex: true }).find("abcabc"),
  ).toEqual([1, 4]);
  expect(compileLineMatcher({ pattern: "x*", regex: true }).find("")).toEqual([
    0,
  ]);
  expect(compileLineMatcher({ pattern: "a+", regex: true }).find("")).toEqual(
    [],
  );
});

test("counted and lazy quantifier forms compile and match", () => {
  expect(
    compileLineMatcher({ pattern: "a{2}", regex: true }).find("aaaa"),
  ).toEqual([0, 2]);
  expect(
    compileLineMatcher({ pattern: "a{2,}", regex: true }).find("aaaa"),
  ).toEqual([0]);
  expect(
    compileLineMatcher({ pattern: "a{2,3}", regex: true }).find("aaaaa"),
  ).toEqual([0, 3]);
  expect(
    compileLineMatcher({ pattern: "a*?", regex: true }).find("baa"),
  ).toEqual([0, 1, 2, 3]);
  expect(
    compileLineMatcher({ pattern: "a+?", regex: true }).find("baa"),
  ).toEqual([1, 2]);
});

test("a brace that is not a counted quantifier stays a literal", () => {
  expect(
    compileLineMatcher({ pattern: "a{", regex: true }).find("a{a{"),
  ).toEqual([0, 2]);
  expect(
    compileLineMatcher({ pattern: "a{2", regex: true }).find("xa{2y"),
  ).toEqual([1]);
});

test("escapes and character classes are scanned as atoms, not quantifiers", () => {
  expect(
    compileLineMatcher({ pattern: "\\.", regex: true }).find("a.b"),
  ).toEqual([1]);
  expect(
    compileLineMatcher({ pattern: "\\\\", regex: true }).find("a\\b"),
  ).toEqual([1]);
  expect(
    compileLineMatcher({ pattern: "[abc]", regex: true }).find("xbya"),
  ).toEqual([1, 3]);
  expect(
    compileLineMatcher({ pattern: "[a+]+", regex: true }).find("a+a+"),
  ).toEqual([0]);
  expect(
    compileLineMatcher({ pattern: "[\\]]+", regex: true }).find("a]]b"),
  ).toEqual([1]);
  expect(
    compileLineMatcher({ pattern: "[\\d]+", regex: true }).find("a1b22"),
  ).toEqual([1, 3]);
});

test("quantified groups without an inner quantifier are allowed", () => {
  expect(
    compileLineMatcher({ pattern: "(ab)+", regex: true }).find("ababab"),
  ).toEqual([0]);
  expect(
    compileLineMatcher({ pattern: "(?:abc)+", regex: true }).find("abcabc"),
  ).toEqual([0]);
  expect(
    compileLineMatcher({ pattern: "(a|b)*", regex: true }).find("abba"),
  ).toEqual([0, 4]);
  // Alternation-only shapes are a documented non-goal of the guard.
  expect(
    compileLineMatcher({ pattern: "(a|a)+", regex: true }).find("aa"),
  ).toEqual([0]);
});

test("groups containing a quantifier but no outer quantifier are allowed", () => {
  expect(
    compileLineMatcher({ pattern: "(a+)", regex: true }).find("aaab"),
  ).toEqual([0]);
  expect(
    compileLineMatcher({ pattern: "(a{2})", regex: true }).find("aaaa"),
  ).toEqual([0, 2]);
  expect(
    compileLineMatcher({ pattern: "(?<word>\\w+)", regex: true }).find(
      "hi there",
    ),
  ).toEqual([0, 3]);
});

test("lookaround group prefixes are skipped correctly by the guard", () => {
  expect(
    compileLineMatcher({ pattern: "(?<=a+)b", regex: true }).find("aab b"),
  ).toEqual([2]);
  expect(
    compileLineMatcher({ pattern: "(?<!x)b", regex: true }).find("ab xb"),
  ).toEqual([1]);
  expect(
    compileLineMatcher({ pattern: "(?!x)b", regex: true }).find("ab xb"),
  ).toEqual([1, 4]);
  expect(
    compileLineMatcher({ pattern: "(?i:AB)", regex: true }).find("abAB"),
  ).toEqual([0, 2]);
});

test("quantifier over a group containing a quantifier is rejected", () => {
  // Assembled from fragments so no literal here is a complete regex: these are compile-rejection fixtures, never executed.
  const nested = (inner: string, outer = "+", prefix = "") =>
    `(${prefix}${inner})${outer}`;
  const catastrophic = [
    nested("a+"),
    nested("a*", "*"),
    nested("a?"),
    nested("a{2,3}"),
    nested("a{2}"),
    nested("a+", "{2}"),
    `(${nested("a+")})`,
    nested("\\d+\\s?") + "$",
    nested("a+", "+", "?:"),
    nested("a+", "+", "?<n>"),
    nested("a+", "+", "?="),
    nested("x+", "+", "?!"),
  ];
  for (const pattern of catastrophic) {
    const error = invalidPatternError(() =>
      compileLineMatcher({ pattern, regex: true }),
    );
    expect(error.code).toBe("invalid_pattern");
    expect(error.retryable).toBe(false);
    expect(error.message).toContain("catastrophic backtracking pattern");
    expect(error.suggestedNextCall).toBe(
      "file_read with match.regex=false (literal mode)",
    );
  }
});

test("an empty pattern is rejected in every mode", () => {
  for (const options of [{ pattern: "" }, { pattern: "", regex: true }]) {
    const error = invalidPatternError(() => compileLineMatcher(options));
    expect(error.message).toBe(
      "file_read match pattern must be a non-empty string",
    );
    expect(error.code).toBe("invalid_pattern");
    expect(error.retryable).toBe(false);
    expect(error.suggestedNextCall).toBe(
      "file_read with match.regex=false (literal mode)",
    );
  }
});

test("invalid regex and empty pattern honor custom prefix and next call", () => {
  const error = invalidPatternError(() =>
    compileLineMatcher({
      messagePrefix: "Invalid search pattern",
      pattern: "(",
      regex: true,
      suggestedNextCall: "text_search with regex=false (literal mode)",
    }),
  );
  expect(error.message).toStartWith("Invalid search pattern: ");
  expect(error.message).toContain("Invalid regular expression");
  expect(error.code).toBe("invalid_pattern");
  expect(error.retryable).toBe(false);
  expect(error.suggestedNextCall).toBe(
    "text_search with regex=false (literal mode)",
  );

  const empty = invalidPatternError(() =>
    compileLineMatcher({
      messagePrefix: "Invalid search pattern",
      pattern: "",
      suggestedNextCall: "text_search with regex=false (literal mode)",
    }),
  );
  expect(empty.suggestedNextCall).toBe(
    "text_search with regex=false (literal mode)",
  );
});

test("find is pure across calls for every mode", () => {
  const literal = compileLineMatcher({ pattern: "aa" });
  expect(literal.find("aaaaa")).toEqual([0, 2]);
  expect(literal.find("aaaaa")).toEqual([0, 2]);

  const insensitive = compileLineMatcher({
    caseSensitive: false,
    pattern: "AA",
  });
  expect(insensitive.find("aAaA")).toEqual([0, 2]);
  expect(insensitive.find("aAaA")).toEqual([0, 2]);
});

test("lazy offsets stop on demand and keep independent UTF-16 cursors", () => {
  const dense = "x".repeat(4 * 1024 * 1024);
  for (const regex of [true, false]) {
    const matcher = compileLineMatcher({ pattern: "x", regex });
    let visited = 0;
    for (const offset of matcher.iterateMatches(dense)) {
      expect(offset).toBe(0);
      visited++;
      break;
    }
    expect(visited).toBe(1);
  }
  const zero = compileLineMatcher({ pattern: "(?=.)|$", regex: true });
  const iterator = zero.iterateMatches("😀x")[Symbol.iterator]();
  expect(iterator.next().value).toBe(0);
  expect([...zero.iterateMatches("a")]).toEqual([0, 1]);
  expect(iterator.next().value).toBe(1);
  expect([...zero.iterateMatches("😀x")]).toEqual([0, 1, 2, 3]);
});
