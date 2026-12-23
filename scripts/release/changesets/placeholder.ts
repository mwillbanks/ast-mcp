export const nextRelease = "NEXT_RELEASE";
const token = /\bNEXT_RELEASE\b/u;

export function hasReleasePlaceholder(source: string): boolean {
  return token.test(source);
}

export function stampReleasePlaceholder(
  source: string,
  version: string,
): string {
  return source.replaceAll(new RegExp(token, "gu"), version);
}
