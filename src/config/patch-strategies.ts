export const PATCH_STRATEGIES = ["ast", "aider_block", "unified_diff"] as const;
export type PatchStrategyName = (typeof PATCH_STRATEGIES)[number];

export function supportsUnifiedDiff(): boolean {
  return (
    typeof Bun.diff?.parsePatch === "function" &&
    typeof Bun.diff?.applyPatch === "function"
  );
}

export function supportedPatchStrategies(): PatchStrategyName[] {
  return PATCH_STRATEGIES.filter(
    (name) => name !== "unified_diff" || supportsUnifiedDiff(),
  );
}
