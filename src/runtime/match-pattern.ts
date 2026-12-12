export interface LineMatcherOptions {
  caseSensitive?: boolean;
  messagePrefix?: string;
  pattern: string;
  regex?: boolean;
  suggestedNextCall?: string;
}

export interface LineMatcher {
  find(text: string): number[];
}

// shortcut: only quantifier-over-group-containing-a-quantifier patterns are
// rejected at compile time; alternation-only catastrophic patterns (for
// example (a|a)+) are not. Upgrade when the matcher moves off the event
// loop or gains deadline isolation.

function invalidPattern(message: string, suggestedNextCall: string): Error {
  return Object.assign(new Error(message), {
    code: "invalid_pattern",
    retryable: false,
    suggestedNextCall,
  });
}

function escapeRegExp(pattern: string): string {
  return pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function quantifierLengthAt(pattern: string, index: number): number {
  const char = pattern[index];
  if (char === "*" || char === "+" || char === "?") return 1;
  if (char === "{") {
    const match = /^\{\d+(?:,\d*)?\}/.exec(pattern.slice(index));
    return match ? match[0].length : 0;
  }
  return 0;
}

function hasQuantifierOverQuantifiedGroup(pattern: string): boolean {
  interface Frame {
    hasQuantifier: boolean;
  }
  const stack: Frame[] = [{ hasQuantifier: false }];
  let lastAtom = false;
  let inClass = false;
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] as string;
    if (inClass) {
      if (char === "\\") index += 1;
      else if (char === "]") {
        inClass = false;
        lastAtom = true;
      }
      continue;
    }
    if (char === "\\") {
      index += 1;
      lastAtom = true;
      continue;
    }
    if (char === "[") {
      inClass = true;
      continue;
    }
    if (char === "(") {
      stack.push({ hasQuantifier: false });
      lastAtom = false;
      if (pattern[index + 1] === "?") {
        let next = index + 2;
        if (pattern[next] === "<") {
          if (pattern[next + 1] === "=" || pattern[next + 1] === "!") {
            next += 2;
          } else {
            const end = pattern.indexOf(">", next);
            next = end < 0 ? pattern.length : end + 1;
          }
        } else if (
          pattern[next] === ":" ||
          pattern[next] === "=" ||
          pattern[next] === "!"
        ) {
          next += 1;
        }
        index = next - 1;
      }
      continue;
    }
    if (char === ")") {
      const frame = stack.pop() ?? { hasQuantifier: false };
      if (stack.length === 0) stack.push({ hasQuantifier: false });
      const quantifierLength = quantifierLengthAt(pattern, index + 1);
      if (quantifierLength > 0 && frame.hasQuantifier) return true;
      const parent = stack[stack.length - 1] as Frame;
      if (frame.hasQuantifier || quantifierLength > 0)
        parent.hasQuantifier = true;
      lastAtom = true;
      index += quantifierLength;
      continue;
    }
    if (char === "|") {
      lastAtom = false;
      continue;
    }
    const quantifierLength = quantifierLengthAt(pattern, index);
    if (quantifierLength > 0 && lastAtom) {
      (stack[stack.length - 1] as Frame).hasQuantifier = true;
      index += quantifierLength - 1;
      continue;
    }
    lastAtom = true;
  }
  return false;
}

function regexFind(regex: RegExp, text: string): number[] {
  const found: number[] = [];
  regex.lastIndex = 0;
  for (let hit = regex.exec(text); hit; hit = regex.exec(text)) {
    found.push(hit.index);
    if (hit[0].length === 0) regex.lastIndex += 1;
  }
  return found;
}

export function compileLineMatcher(options: LineMatcherOptions): LineMatcher {
  const prefix = options.messagePrefix ?? "Invalid match pattern";
  const suggestedNextCall =
    options.suggestedNextCall ??
    "file_read with match.regex=false (literal mode)";
  if (!options.pattern)
    throw invalidPattern(
      "file_read match pattern must be a non-empty string",
      suggestedNextCall,
    );
  const caseSensitive = options.caseSensitive ?? true;
  if (options.regex) {
    let regex: RegExp;
    try {
      regex = new RegExp(options.pattern, "g" + (caseSensitive ? "" : "i"));
    } catch (cause) {
      throw invalidPattern(
        prefix +
          ": " +
          (cause instanceof Error ? cause.message : String(cause)),
        suggestedNextCall,
      );
    }
    if (hasQuantifierOverQuantifiedGroup(options.pattern))
      throw invalidPattern(
        prefix +
          ": catastrophic backtracking pattern (quantifier over a group containing a quantifier)",
        suggestedNextCall,
      );
    return {
      find(text) {
        return regexFind(regex, text);
      },
    };
  }
  if (caseSensitive) {
    const needle = options.pattern;
    return {
      find(text) {
        const found: number[] = [];
        for (
          let index = text.indexOf(needle);
          index >= 0;
          index = text.indexOf(needle, index + needle.length)
        )
          found.push(index);
        return found;
      },
    };
  }
  const regex = new RegExp(escapeRegExp(options.pattern), "gi");
  return {
    find(text) {
      return regexFind(regex, text);
    },
  };
}
