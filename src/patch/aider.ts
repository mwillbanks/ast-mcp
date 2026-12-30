import {
  applyAiderBlockCascade as applyAiderBlockHelper,
  type MatcherContext,
  parseAiderBlocksFromOutput as parseAiderBlocksHelper,
} from "../helpers/aider";

export { createMatcherContext, type MatcherContext } from "../helpers/aider";

export interface SearchReplaceBlock {
  filename: string;
  replace: string;
  search: string;
}
export interface AiderReplacement {
  content: string;
  method:
    | "append"
    | "exact"
    | "whitespace"
    | "relative-indentation"
    | "diff-match-patch";
}

export function parseAiderBlocks(output: string): SearchReplaceBlock[] {
  return parseAiderBlocksHelper(output);
}

export function applyAiderBlock(
  fileContent: string,
  searchInput: string,
  replaceInput: string,
  context?: MatcherContext,
): AiderReplacement {
  return applyAiderBlockHelper(fileContent, searchInput, replaceInput, context);
}
