export const releaseBranch = "chore/changesets-release";
export const releaseBranchRef = "refs/heads/" + releaseBranch;
export const releaseBotId = 41898282;
export const releaseBotName = "github-actions[bot]";
export const releaseBotEmail =
  releaseBotId + "+" + releaseBotName + "@users.noreply.github.com";

const sourcePattern = /^[0-9a-f]{40}$/u;
const stablePattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const snapshotTagPrefix = "canary-g";
const canaryPrefix = "0.0.0-" + snapshotTagPrefix;

export function isReleaseSource(value: unknown): value is string {
  return typeof value === "string" && sourcePattern.test(value);
}

export function canarySnapshotTag(source: string): string {
  if (!isReleaseSource(source))
    throw new Error("Expected a full lowercase source SHA");
  return snapshotTagPrefix + source;
}

export function canaryVersion(source: string): string {
  return "0.0.0-" + canarySnapshotTag(source);
}

export function parseCanaryVersion(version: unknown): string | undefined {
  if (typeof version !== "string" || !version.startsWith(canaryPrefix))
    return undefined;
  const source = version.slice(canaryPrefix.length);
  return isReleaseSource(source) ? source : undefined;
}

export function validateReleaseVersion(value: unknown): string {
  if (typeof value !== "string" || !stablePattern.test(value))
    throw new Error("Invalid AST-MCP release version");
  return value;
}
