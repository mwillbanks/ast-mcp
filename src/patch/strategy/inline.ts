import {
  type ParserLanguageId,
  rewriteStructuralMatches,
} from "../../intelligence/parser/index.ts";
import type { PatchStrategyName } from "../../runtime/file-capabilities";
import { FILE_SNAPSHOT_MAX_BYTES } from "../../runtime/file-snapshot.ts";
import {
  applyAiderBlock,
  createMatcherContext,
  type MatcherContext,
} from "../aider";
import type {
  AstRule,
  PreparedStrategyPatch,
  InlineContext,
} from "../strategy";
import { prepareUnifiedDiff } from "./unifiedDiff";

interface InlineAdapter {
  name: PatchStrategyName;
  prepare(context: InlineContext): Promise<PreparedStrategyPatch>;
}

export const inlineUnifiedDiffStrategy: InlineAdapter = {
  name: "unified_diff",
  async prepare(context) {
    if (!context.capabilities.effective.patch.includes("unified_diff"))
      throw Object.assign(
        new Error(
          "patchStrategy 'unified_diff' is not available for this file",
        ),
        { code: "patch_strategy_unavailable", retryable: true },
      );
    if (
      !context.filePath ||
      !context.unifiedDiff ||
      context.astRules.length ||
      context.aiderBlocks.length
    )
      throw Object.assign(
        new Error("patchStrategy 'unified_diff' requires only unifiedDiff"),
        { code: "patch_strategy_arguments", retryable: true },
      );
    return prepareUnifiedDiff(
      context.original,
      context.target ?? context.filePath,
      context.unifiedDiff,
      context.filePath,
    );
  },
};

function validateAst(
  context: InlineContext,
): asserts context is InlineContext & { language: string } {
  if (
    !context.language ||
    !context.capabilities.effective.patch.includes("ast")
  )
    throw Object.assign(
      new Error(
        `patchStrategy 'ast' is not available for this file; available strategies: ${context.capabilities.effective.patch.join(", ") || "none"}`,
      ),
      {
        code: "patch_strategy_unavailable",
        details: { capabilities: context.capabilities },
        retryable: true,
      },
    );
  if (
    context.astRules.length === 0 ||
    context.aiderBlocks.length > 0 ||
    context.unifiedDiff !== undefined
  )
    throw Object.assign(
      new Error("patchStrategy 'ast' requires astRules and no aiderBlocks"),
      { code: "patch_strategy_arguments", retryable: true },
    );
}

function structuralFailure(error: unknown, rule: AstRule): Error {
  const message = error instanceof Error ? error.message : String(error);
  const matchCount = message.match(/expected (\d+) matches but found (\d+)/);
  if (matchCount) {
    const expected = Number(matchCount[1]);
    const matches = Number(matchCount[2]);
    return Object.assign(
      new Error(`AST rule matched ${matches} nodes; expected ${expected}`),
      {
        code: "ast_match_count",
        details: { expected, matches, pattern: rule.pattern },
        retryable: true,
        suggestedNextCall: "run",
      },
    );
  }
  if (message.includes("overlap"))
    return Object.assign(new Error(message), {
      code: "ast_rewrite_overlap",
      details: { pattern: rule.pattern },
      retryable: true,
      suggestedNextCall: "run",
    });
  return Object.assign(new Error(message), {
    code: "ast_preview_error",
    details: { pattern: rule.pattern },
    retryable: true,
    suggestedNextCall: "run",
  });
}

export const inlineAstStrategy: InlineAdapter = {
  name: "ast",
  async prepare(context) {
    validateAst(context);
    let candidate = context.original;
    const budget = {
      remaining: FILE_SNAPSHOT_MAX_BYTES - Buffer.byteLength(candidate),
    };
    let matches = 0;
    for (const rule of context.astRules) {
      try {
        const rewritten = rewriteStructuralMatches(
          candidate,
          context.language as ParserLanguageId,
          [
            {
              expectedMatches: rule.expectedMatches ?? 1,
              pattern: rule.pattern,
              replacement: rule.fix,
            },
          ],
          undefined,
          { output: "candidate", budget },
        );
        candidate = rewritten.source;
        matches += rewritten.matchCount;
      } catch (error) {
        throw structuralFailure(error, rule);
      }
    }
    return {
      candidate,
      metadata: {
        engine: "ast-mcp.native",
        matches,
        operations: context.astRules.length,
        strategy: "ast",
      },
    };
  },
};

function validateAider(context: InlineContext): void {
  if (!context.capabilities.effective.patch.includes("aider_block"))
    throw Object.assign(
      new Error(
        `patchStrategy 'aider_block' is not available for this file; available strategies: ${context.capabilities.effective.patch.join(", ") || "none"}`,
      ),
      {
        code: "patch_strategy_unavailable",
        details: { capabilities: context.capabilities },
        retryable: true,
      },
    );
  if (
    context.aiderBlocks.length === 0 ||
    context.astRules.length > 0 ||
    context.unifiedDiff !== undefined
  )
    throw Object.assign(
      new Error(
        "patchStrategy 'aider_block' requires aiderBlocks and no astRules",
      ),
      { code: "patch_strategy_arguments", retryable: true },
    );
}

function assertAiderMatcher(
  context: InlineContext,
  method: string,
  operation: number,
): void {
  if (method === "append") return;
  if (context.capabilities.effective.aiderMatchers.includes(method as never))
    return;
  throw Object.assign(
    new Error(`Aider matcher '${method}' is disabled by policy`),
    {
      code: "aider_matcher_disabled",
      details: {
        capabilities: context.capabilities,
        matcher: method,
        operation,
      },
      retryable: true,
    },
  );
}

function applyConfiguredAiderBlock(
  context: InlineContext,
  content: string,
  block: InlineContext["aiderBlocks"][number],
  operation: number,
  matcher: MatcherContext,
) {
  matcher.operation = operation;
  const result = applyAiderBlock(content, block.search, block.replace, matcher);
  matcher.checkpoint();
  assertAiderMatcher(context, result.method, operation);
  return result;
}

function prepareAiderBlocks(context: InlineContext) {
  const matcher = createMatcherContext(context.signal);
  let content = context.original;
  const methods: string[] = [];
  for (const [index, block] of context.aiderBlocks.entries()) {
    const result = applyConfiguredAiderBlock(
      context,
      content,
      block,
      index + 1,
      matcher,
    );
    content = result.content;
    methods.push(result.method);
  }
  return { content, methods };
}

export const inlineAiderBlockStrategy: InlineAdapter = {
  name: "aider_block",
  async prepare(context) {
    validateAider(context);
    const { content, methods } = prepareAiderBlocks(context);
    return {
      candidate: content,
      metadata: {
        matchMethods: methods,
        operations: context.aiderBlocks.length,
        strategy: "aider_block",
      },
    };
  },
};
