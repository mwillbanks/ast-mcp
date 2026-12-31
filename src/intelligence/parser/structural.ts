import { parse, type SgNode } from "@ast-grep/napi";

import { FILE_SNAPSHOT_MAX_BYTES } from "../../runtime/file-snapshot.ts";
import { compareSourceRanges } from "../graph/shared.ts";
import { SourceCoordinateIndex, sha256 } from "./coordinates.ts";
import { defaultLanguageRegistry, type LanguageRegistry } from "./registry.ts";
import type {
  ParserLanguageId,
  StructuralMatch,
  StructuralRewriteCandidate,
  StructuralRewriteOperation,
} from "./types.ts";

function structuralSource(
  source: string,
  languageId: ParserLanguageId,
  registry: LanguageRegistry,
) {
  const grammar = registry.get(languageId);
  if (!registry.parserAvailable(languageId)) {
    throw new TypeError(
      `Parser is unavailable in this language profile: ${languageId}`,
    );
  }
  registry.registerDynamicGrammars();
  const root = parse(grammar.astGrepLanguage, source).root();
  return { grammar, root };
}

interface MatchDemand<T> {
  count(total: number): void;
  hasRoom(): boolean;
  emit(item: T): void;
}

export function findStructuralMatches(
  source: string,
  languageId: ParserLanguageId,
  pattern: string,
  registry: LanguageRegistry = defaultLanguageRegistry,
  demand?: MatchDemand<StructuralMatch>,
): StructuralMatch[] {
  const { grammar, root } = structuralSource(source, languageId, registry);
  const nodes = root.findAll(pattern);
  demand?.count(nodes.length);
  if (!nodes.length || (demand && !demand.hasRoom())) return [];
  const coordinates = new SourceCoordinateIndex(source);
  nodes.sort((left, right) =>
    compareSourceRanges(left.range(), right.range(), {
      left: String(left.kind()),
      right: String(right.kind()),
    }),
  );
  const sourceHash = sha256(source);
  const matches: StructuralMatch[] = [];
  for (const [ordinal, node] of nodes.entries()) {
    if (demand && !demand.hasRoom()) break;
    const range = coordinates.fromAstRange(node.range());
    const match = {
      id: sha256(
        JSON.stringify([
          grammar.grammarFingerprint,
          sourceHash,
          pattern,
          range.startCoordinate.utf16Offset,
          range.endCoordinate.utf16Offset,
        ]),
      ),
      kind: String(node.kind()),
      ordinal,
      range,
      text: node.text(),
    };
    if (demand) demand.emit(match);
    else matches.push(match);
  }
  return matches;
}

interface ExpansionBudget {
  remaining: number;
}

function renderReplacement(
  template: string,
  node: SgNode,
  source: string,
  available: number,
) {
  const captures = new Map<string, { text: string; bytes: number }>();
  let bytes = 0;
  let offset = 0;
  // Count the exact UTF-8 expansion before constructing the replacement.
  const tokens = /\$\$\$([A-Z_][A-Z0-9_]*)|\$([A-Z_][A-Z0-9_]*)/g;
  for (const match of template.matchAll(tokens)) {
    const [token, multiple, single] = match;
    let capture = captures.get(token);
    if (!capture) {
      const nodes = multiple
        ? node.getMultipleMatches(multiple)
        : [node.getMatch(single!)];
      const first = nodes[0],
        last = nodes.at(-1);
      const text =
        first && last
          ? source.slice(first.range().start.index, last.range().end.index)
          : multiple
            ? ""
            : token;
      capture = { text, bytes: Buffer.byteLength(text) };
      captures.set(token, capture);
    }
    bytes +=
      Buffer.byteLength(template.slice(offset, match.index)) + capture.bytes;
    if (bytes > available)
      throw new RangeError("Structural expansion exceeds the patch byte limit");
    offset = match.index + token.length;
  }
  bytes += Buffer.byteLength(template.slice(offset));
  if (bytes > available)
    throw new RangeError("Structural expansion exceeds the patch byte limit");
  return {
    bytes,
    replacement: captures.size
      ? template.replace(tokens, (token) => captures.get(token)!.text)
      : template,
  };
}

type PreviewOperation = Omit<StructuralRewriteOperation, "expectedMatches"> & {
  expectedMatches?: number;
};
type RewriteOptions = {
  output: "candidate" | "matches";
  budget?: ExpansionBudget;
  demand?: MatchDemand<StructuralRewriteCandidate["edits"][number]>;
};

export function rewriteStructuralMatches(
  source: string,
  languageId: ParserLanguageId,
  operations: readonly StructuralRewriteOperation[],
  registry?: LanguageRegistry,
): StructuralRewriteCandidate;
export function rewriteStructuralMatches(
  source: string,
  languageId: ParserLanguageId,
  operations: readonly StructuralRewriteOperation[],
  registry: LanguageRegistry | undefined,
  options: RewriteOptions & { output: "candidate" },
): { source: string; matchCount: number };
export function rewriteStructuralMatches(
  source: string,
  languageId: ParserLanguageId,
  operations: readonly PreviewOperation[],
  registry: LanguageRegistry | undefined,
  options: RewriteOptions & { output: "matches" },
): Pick<StructuralRewriteCandidate, "edits">;
export function rewriteStructuralMatches(
  source: string,
  languageId: ParserLanguageId,
  operations: readonly PreviewOperation[],
  registry: LanguageRegistry = defaultLanguageRegistry,
  options?: RewriteOptions,
):
  | Pick<StructuralRewriteCandidate, "edits">
  | StructuralRewriteCandidate
  | { source: string; matchCount: number } {
  const { grammar, root } = structuralSource(source, languageId, registry);
  const pending: Array<{
    node: SgNode;
    ordinal: number;
    operationIndex: number;
    start: number;
    end: number;
  }> = [];
  for (const [operationIndex, operation] of operations.entries()) {
    if (
      (operation.expectedMatches !== undefined ||
        options?.output !== "matches") &&
      (!Number.isInteger(operation.expectedMatches) ||
        operation.expectedMatches! < 0)
    )
      throw new TypeError("Expected match count must be a nonnegative integer");
    const nodes = root
      .findAll(operation.pattern)
      .sort((left, right) => compareSourceRanges(left.range(), right.range()));
    if (
      operation.expectedMatches !== undefined &&
      nodes.length !== operation.expectedMatches
    )
      throw new RangeError(
        `Structural operation ${operationIndex} expected ${operation.expectedMatches} matches but found ${nodes.length}`,
      );
    if (
      Array.isArray(operation.replacement) &&
      operation.replacement.length !== nodes.length
    )
      throw new RangeError(
        `Structural operation ${operationIndex} requires one replacement per match`,
      );
    nodes.forEach((node, ordinal) => {
      const { start, end } = node.range();
      pending.push({
        node,
        ordinal,
        operationIndex,
        start: start.index,
        end: end.index,
      });
    });
  }
  pending.sort(
    (left, right) => left.start - right.start || left.end - right.end,
  );
  let previousEnd = 0;
  for (const { start, end } of pending) {
    if (start < previousEnd)
      throw new RangeError("Structural rewrite matches overlap");
    if (end < start || end > source.length)
      throw new RangeError("Structural match outside source");
    previousEnd = end;
  }
  // Native matching and overlap validation cover even rows outside the page.
  // Only materialize replacements for the remaining display demand.
  const demand = options?.output === "matches" ? options.demand : undefined;
  demand?.count(pending.length);
  if (demand && (!pending.length || !demand.hasRoom())) return { edits: [] };
  const budget = options?.budget ?? {
    remaining: FILE_SNAPSHOT_MAX_BYTES - Buffer.byteLength(source),
  };
  // Worker candidates need only native edits; previews need no committed source.
  const coordinates =
    options?.output === "candidate"
      ? undefined
      : new SourceCoordinateIndex(source);
  const sourceHash = coordinates ? sha256(source) : undefined;
  const nativeEdits: Array<{
    startPos: number;
    endPos: number;
    insertedText: string;
  }> = [];
  const matches: StructuralMatch[] = [];
  const edits: StructuralRewriteCandidate["edits"] = [];
  let growth = 0;
  for (const { node, ordinal, operationIndex, start, end } of pending) {
    if (demand && !demand.hasRoom()) break;
    const operation = operations[operationIndex]!;
    const template =
      typeof operation.replacement === "string"
        ? operation.replacement
        : operation.replacement[ordinal]!;
    const removed = Buffer.byteLength(source.slice(start, end));
    const { bytes, replacement } = renderReplacement(
      template,
      node,
      source,
      removed + budget.remaining - growth,
    );
    growth += Math.max(0, bytes - removed);
    if (options?.output !== "matches")
      nativeEdits.push({
        startPos: start,
        endPos: end,
        insertedText: replacement,
      });
    if (!coordinates) continue;
    const range = coordinates.range(start, end);
    const id = sha256(
      JSON.stringify([
        grammar.grammarFingerprint,
        sourceHash,
        operationIndex,
        operation.pattern,
        start,
        end,
      ]),
    );
    const edit = { matchId: id, range, replacement };
    if (demand) demand.emit(edit);
    else edits.push(edit);
    if (!options)
      matches.push({
        id,
        kind: String(node.kind()),
        ordinal,
        range,
        text: source.slice(start, end),
      });
  }
  budget.remaining -= growth;
  if (options?.output === "matches") return { edits };
  const candidate = root.commitEdits(nativeEdits);
  return options?.output === "candidate"
    ? { source: candidate, matchCount: nativeEdits.length }
    : { source: candidate, edits, matches };
}
