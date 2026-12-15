/**
 * Hash-derived identifiers (fingerprints, artifact IDs, digests) are opaque
 * values that change with dependency and grammar upgrades. Golden
 * comparisons normalize them on both sides and assert behavior instead;
 * tests assert their shape separately where it matters.
 */
const hashKeyPattern = /(?:Fingerprint|ArtifactId|Digest|Checksum|sha256)$/i;

export function normalizeHashFields<T>(value: T): T {
  if (Array.isArray(value))
    return value.map((item) => normalizeHashFields(item)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        hashKeyPattern.test(key) && typeof entry === "string"
          ? "<hash>"
          : normalizeHashFields(entry),
      ]),
    ) as T;
  }
  return value;
}
