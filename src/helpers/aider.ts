import { DiffMatchPatch } from "diff-match-patch-ts";

import type { AiderReplacement, SearchReplaceBlock } from "../patch/aider";
import { normalizeNewlines, normalizeWhitespaceLine } from "./string";

export function parseAiderBlocksFromOutput(
  output: string,
): SearchReplaceBlock[] {
  const blocks: SearchReplaceBlock[] = [];
  const lines = output.split(/\r?\n/);
  let filename = "";
  let mode: "outside" | "search" | "replace" = "outside";
  let search: string[] = [];
  let replace: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.startsWith("<<<<<<< SEARCH")) {
      const prior = lines[index - 1]?.trim();
      if (prior && !prior.includes("```"))
        filename = prior.replace(/[:`*]/g, "").trim();
      search = [];
      replace = [];
      mode = "search";
    } else if (line.startsWith("=======")) mode = "replace";
    else if (line.startsWith(">>>>>>>")) {
      if (mode !== "replace")
        throw new Error(
          "Malformed Aider block: replacement terminator arrived out of order",
        );
      blocks.push({
        filename,
        replace: replace.join("\n"),
        search: search.join("\n"),
      });
      mode = "outside";
    } else if (mode === "search") search.push(line);
    else if (mode === "replace") replace.push(line);
  }
  if (mode !== "outside")
    throw new Error("Malformed Aider block: unterminated SEARCH/REPLACE block");
  return blocks;
}

function replaceLines(
  contentLines: string[],
  start: number,
  count: number,
  replacement: string,
): string {
  const before = contentLines.slice(0, start).join("\n");
  const after = contentLines.slice(start + count).join("\n");
  return (
    before + (before ? "\n" : "") + replacement + (after ? "\n" : "") + after
  );
}

export interface MatcherContext {
  signal?: AbortSignal;
  operation?: number;
  checkpoint(): void;
  counters: { shifts: number; locations: number; windows: number };
}

export function createMatcherContext(signal?: AbortSignal): MatcherContext {
  return {
    signal,
    counters: { shifts: 0, locations: 0, windows: 0 },
    checkpoint() {
      if (signal?.aborted)
        throw Object.assign(new Error("Patch preparation aborted"), {
          code: "aborted",
          retryable: true,
        });
    },
  };
}

function* occurrences(
  content: string,
  needle: string,
  context: MatcherContext,
) {
  for (
    let index = content.indexOf(needle);
    index >= 0;
    index = content.indexOf(needle, index + 1)
  ) {
    context.checkpoint();
    yield index;
  }
}

class Matches {
  count = 0;
  readonly offsets: number[] = [];
  add(index: number) {
    this.count++;
    if (this.offsets.length < 20) this.offsets.push(index);
  }

  assertUnique(method: string, starts: number[]) {
    if (this.count < 2) return;
    const locations = this.offsets.map((offset) => {
      let low = 0;
      let high = starts.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (starts[mid] <= offset) low = mid + 1;
        else high = mid;
      }
      return { line: low };
    });
    throw Object.assign(
      new Error(
        `Aider ${method} match is ambiguous (${this.count} candidates)`,
      ),
      {
        code: "aider_ambiguous",
        retryable: true,
        suggestedNextCall:
          "file_read with a narrower SEARCH block, then file_patch with preview=true",
        details: { matches: this.count, locations },
      },
    );
  }
}

function lineStarts(
  content: string,
  context: MatcherContext,
  through = content.length,
) {
  const starts = [0];
  for (const index of occurrences(content, "\n", context)) {
    if (index >= through) break;
    starts.push(index + 1);
  }
  return starts;
}

function exactReplacement(
  content: string,
  search: string,
  replace: string,
  context: MatcherContext,
): AiderReplacement | undefined {
  const matches = new Matches();
  for (const index of occurrences(content, search, context)) matches.add(index);
  if (!matches.count) return;
  if (matches.count > 1)
    matches.assertUnique(
      "exact",
      lineStarts(content, context, matches.offsets.at(-1)),
    );
  const index = matches.offsets[0];
  return {
    content:
      content.slice(0, index) + replace + content.slice(index + search.length),
    method: "exact",
  };
}

interface LineIndex {
  starts: number[];
  lines: string[];
  searchLines: string[];
  context: MatcherContext;
}

function whitespaceReplacement(
  { starts, lines, searchLines, context }: LineIndex,
  replace: string,
): AiderReplacement | undefined {
  const normalize = (line: string) => {
    context.checkpoint();
    return normalizeWhitespaceLine(line);
  };
  const target = searchLines.map(normalize);
  const normalized = lines.map(normalize);
  const matches = new Matches();
  let first = 0;
  for (let start = 0; start < lines.length; start++) {
    context.checkpoint();
    if (target.every((line, i) => line === (normalized[start + i] ?? ""))) {
      if (!matches.count) first = start;
      matches.add(starts[start]);
    }
  }
  matches.assertUnique("whitespace", starts);
  if (matches.count)
    return {
      content: replaceLines(lines, first, target.length, replace),
      method: "whitespace",
    };
}

function indentation(line: string) {
  return line.match(/^[ \t]*/)?.[0] ?? "";
}

function distinctIndents({ lines, context }: LineIndex, sample: string) {
  const indents = new Set<string>();
  const body = sample.trim();
  for (const line of lines) {
    context.checkpoint();
    if (line.trim() === body) indents.add(indentation(line));
  }
  indents.delete(indentation(sample));
  return indents;
}

interface ShiftedLine {
  shift: boolean;
  body: string;
}

// Only the first line can start mid-line. Later lines must follow a newline.
function shiftedEnd(
  content: string,
  position: number,
  view: ShiftedLine[],
  indent: string,
  context: MatcherContext,
) {
  for (let i = 1; i < view.length; i++) {
    context.checkpoint();
    if (content[position++] !== "\n") return;
    const { shift, body } = view[i];
    if (shift) {
      if (!content.startsWith(indent, position)) return;
      position += indent.length;
    }
    if (!content.startsWith(body, position)) return;
    position += body.length;
  }
  return position;
}

function relativeIndentationReplacement(
  content: string,
  index: LineIndex,
  replace: string,
): AiderReplacement | undefined {
  const { starts, searchLines, context } = index;
  const sample = searchLines.find((line) => line.trim());
  if (!sample) return;
  const indents = distinctIndents(index, sample);
  if (!indents.size) return;
  const original = indentation(sample);
  const view = searchLines.map((line) =>
    line.startsWith(original)
      ? { shift: true, body: line.slice(original.length) }
      : { shift: false, body: line },
  );
  const first = view[0];
  const matches = new Matches();
  let end = 0;
  for (const indent of indents) {
    context.counters.shifts++;
    context.checkpoint();
    const prefix = first.shift ? indent : "";
    // An empty first body always precedes a newline since sample is nonblank.
    for (const position of occurrences(content, first.body || "\n", context)) {
      const start = position - prefix.length;
      if (start < 0 || !content.startsWith(prefix, start)) continue;
      const next = shiftedEnd(
        content,
        position + first.body.length,
        view,
        indent,
        context,
      );
      if (next === undefined) continue;
      matches.add(start);
      end = next;
    }
  }
  matches.assertUnique("indentation", starts);
  if (matches.count)
    return {
      content:
        content.slice(0, matches.offsets[0]) + replace + content.slice(end),
      method: "relative-indentation",
    };
}

type FuzzyCandidate = { index: number; length: number; ratio: number };

function* fuzzyLocations(
  content: string,
  anchor: string,
  matcher: DiffMatchPatch,
  context: MatcherContext,
) {
  let found = false;
  for (const index of occurrences(content, anchor, context)) {
    found = true;
    yield index;
  }
  if (found) return;
  context.checkpoint();
  const fallback = (
    matcher as unknown as {
      match_main(text: string, pattern: string, location: number): number;
    }
  ).match_main(content, anchor, 0);
  context.checkpoint();
  if (fallback >= 0) yield fallback;
}

function bestFuzzyCandidate(
  content: string,
  search: string,
  index: number,
  matcher: DiffMatchPatch,
  context: MatcherContext,
  limit: number,
): FuzzyCandidate | undefined {
  const adjustment = Math.min(64, Math.max(4, Math.ceil(search.length * 0.2)));
  const minimum = Math.max(1, search.length - adjustment);
  const maximum = Math.min(content.length - index, search.length + adjustment);
  let best: FuzzyCandidate | undefined;
  for (let length = minimum; length <= maximum; length++) {
    context.checkpoint();
    const denominator = Math.max(search.length, length);
    // Every insertion or deletion changes length by at most one.
    if (Math.abs(length - search.length) / denominator > limit + Number.EPSILON)
      continue;
    context.counters.windows++;
    const edits = matcher.diff_levenshtein(
      matcher.diff_main(search, content.slice(index, index + length)),
    );
    context.checkpoint();
    const ratio = edits / denominator;
    if (
      !best ||
      ratio < best.ratio ||
      (ratio === best.ratio &&
        Math.abs(length - search.length) <
          Math.abs(best.length - search.length))
    ) {
      best = { index, length, ratio };
      limit = Math.min(limit, ratio);
    }
  }
  return best;
}

function fuzzyReplacement(
  content: string,
  search: string,
  replace: string,
  { starts, context }: LineIndex,
): AiderReplacement {
  const matcher = new DiffMatchPatch();
  matcher.Match_Distance = Math.max(1000, content.length);
  matcher.Match_Threshold = 0.5;
  const anchor = search.slice(0, matcher.Match_MaxBits);
  let best: FuzzyCandidate | undefined;
  let matches = new Matches();
  for (const index of fuzzyLocations(content, anchor, matcher, context)) {
    context.counters.locations++;
    const candidate = bestFuzzyCandidate(
      content,
      search,
      index,
      matcher,
      context,
      best?.ratio ?? 0.5,
    );
    if (!candidate) continue;
    if (!best || candidate.ratio < best.ratio) {
      if (!best || best.ratio - candidate.ratio >= Number.EPSILON)
        matches = new Matches();
      best = candidate;
    }
    if (Math.abs(candidate.ratio - best.ratio) < Number.EPSILON)
      matches.add(index);
  }
  context.checkpoint();
  if (!best || best.ratio > 0.5)
    throw noMatch(
      "Aider cascade match failed: SEARCH block was not found with sufficient confidence",
      context,
      search,
    );
  matches.assertUnique("diff-match-patch", starts);
  return {
    content:
      content.slice(0, best.index) +
      replace +
      content.slice(best.index + best.length),
    method: "diff-match-patch",
  };
}

function noMatch(message: string, context: MatcherContext, search: string) {
  return Object.assign(new Error(message), {
    code: "aider_no_match",
    details: {
      operation: context.operation ?? 1,
      searchPreview: search.slice(0, 200),
    },
    retryable: true,
    suggestedNextCall: "file_read",
  });
}

export function applyAiderBlockCascade(
  fileContent: string,
  searchInput: string,
  replaceInput: string,
  context: MatcherContext = createMatcherContext(),
): AiderReplacement {
  context.checkpoint();
  const content = normalizeNewlines(fileContent);
  const search = normalizeNewlines(searchInput);
  const replace = normalizeNewlines(replaceInput);
  if (!search.trim() && replace.trim())
    return {
      content: content + (content.endsWith("\n") ? "" : "\n") + replace,
      method: "append",
    };
  if (!search)
    throw noMatch(
      "Aider SEARCH block must not be empty when replacement is empty",
      context,
      search,
    );
  const exact = exactReplacement(content, search, replace, context);
  if (exact) return exact;
  const index = {
    lines: content.split("\n"),
    searchLines: search.split("\n"),
    starts: lineStarts(content, context),
    context,
  };
  return (
    whitespaceReplacement(index, replace) ??
    relativeIndentationReplacement(content, index, replace) ??
    fuzzyReplacement(content, search, replace, index)
  );
}
