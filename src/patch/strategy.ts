import type {
  FileCapabilities,
  PatchStrategyName,
} from "../runtime/file-capabilities";
import { aiderBlockStrategy } from "./strategy/aiderBlock";
import { astStrategy } from "./strategy/ast";
import { preparePatchIsolated } from "./strategy/worker-client";

export interface AstRule {
  expectedMatches?: number;
  fix: string;
  pattern: string;
}

export interface AiderBlock {
  replace: string;
  search: string;
}

export interface PatchStrategyContext {
  aiderBlocks: AiderBlock[];
  astRules: AstRule[];
  capabilities: FileCapabilities;
  filePath: string;
  target?: string;
  unifiedDiff?: string;
  language?: string;
  mode: number;
  original: string;
  signal?: AbortSignal;
}

export interface WorkerInput {
  original: string;
  filePath?: string;
  target?: string;
  unifiedDiff?: string;
  language?: string;
  capabilities: {
    effective: Pick<FileCapabilities["effective"], "patch" | "aiderMatchers">;
  };
  aiderBlocks?: AiderBlock[];
  astRules?: AstRule[];
}

export type InlineContext = WorkerInput &
  Pick<PatchStrategyContext, "aiderBlocks" | "astRules" | "signal">;

export interface PatchStrategyMetadata {
  engine?: string;
  matches?: number;
  matchMethods?: string[];
  operations: number;
  strategy: PatchStrategyName;
}

export interface PreparedStrategyPatch {
  candidate: string;
  metadata: PatchStrategyMetadata;
}

export interface PatchStrategyAdapter {
  readonly name: PatchStrategyName;
  prepare(context: PatchStrategyContext): Promise<PreparedStrategyPatch>;
}

const adapters: Record<PatchStrategyName, PatchStrategyAdapter> = {
  aider_block: aiderBlockStrategy,
  ast: astStrategy,
  unified_diff: {
    name: "unified_diff",
    prepare: (context) => preparePatchIsolated("unified_diff", context),
  },
};

export function patchStrategyAdapter(
  strategy: PatchStrategyName | undefined,
): PatchStrategyAdapter {
  if (!strategy)
    throw Object.assign(new Error("patchStrategy is required"), {
      code: "patch_strategy_required",
      retryable: true,
    });
  if (!Object.hasOwn(adapters, strategy))
    throw Object.assign(new Error("Unknown patch strategy"), {
      code: "patch_strategy_unavailable",
      retryable: true,
    });
  return adapters[strategy];
}
