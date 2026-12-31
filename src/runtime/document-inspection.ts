import path from "node:path";

export const DOCUMENT_RESULT_MAX_BYTES = 256 * 1024;

export interface DocumentSelection {
  selector: string;
  value: unknown;
}

export function parseStructuredDocument(
  filePath: string,
  source: string,
): unknown {
  switch (path.extname(filePath).toLowerCase()) {
    case ".json":
      return JSON.parse(source);
    case ".jsonc":
      return Bun.JSONC.parse(source);
    case ".toml":
      return Bun.TOML.parse(source);
    case ".yaml":
    case ".yml":
      return Bun.YAML.parse(source);
    default:
      throw Object.assign(
        new Error(
          "Structured document inspection supports JSON, JSONC, TOML, and YAML files",
        ),
        { code: "document_format_unsupported", retryable: false },
      );
  }
}

export function selectDocumentValue(
  document: unknown,
  selector: string,
): unknown {
  if (selector === "") return document;
  if (!selector.startsWith("/") || /~(?![01])/.test(selector))
    throw Object.assign(new Error(`Invalid RFC 6901 selector: ${selector}`), {
      code: "invalid_document_selector",
      retryable: true,
    });
  return selector
    .slice(1)
    .split("/")
    .map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~"))
    .reduce<unknown>((value, token) => {
      if (Array.isArray(value) && !/^(?:0|[1-9][0-9]*)$/.test(token))
        return undefined;
      if (value && typeof value === "object" && Object.hasOwn(value, token))
        return (value as Record<string, unknown>)[token];
      return undefined;
    }, document);
}

export function selectDocumentValues(
  filePath: string,
  source: string,
  selectors: string[],
): DocumentSelection[] {
  const document = parseStructuredDocument(filePath, source);
  return projectSelections(
    selectors,
    (selector) => ({
      selector,
      value: selectDocumentValue(document, selector),
    }),
    DOCUMENT_RESULT_MAX_BYTES,
  );
}

export function projectSelections<T>(
  selectors: readonly string[],
  resolve: (pointer: string) => T,
  maxBytes: number,
): T[] {
  const cache = new Map<string, { item: T; size: number }>();
  const values: T[] = [];
  let used = 2; // The enclosing array.
  for (const selector of selectors) {
    let entry = cache.get(selector);
    if (!entry) {
      const item = resolve(selector);
      entry = { item, size: Buffer.byteLength(JSON.stringify(item) ?? "null") };
      cache.set(selector, entry);
    }
    used += entry.size + (values.length ? 1 : 0);
    if (used > maxBytes)
      throw Object.assign(
        new Error(
          "Structured document result exceeds the 256 KiB limit; use narrower selectors or text mode",
        ),
        {
          code: "document_result_too_large",
          retryable: true,
          suggestedNextCall: "file_read",
        },
      );
    values.push(entry.item);
  }
  return values;
}
