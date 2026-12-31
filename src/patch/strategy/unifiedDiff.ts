import { supportsUnifiedDiff } from "../../config/patch-strategies";
import type { PreparedStrategyPatch } from "../strategy";

const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:[ \t].*)?$/;
const noNewline = "\\ No newline at end of file";

function invalid(): never {
  throw Object.assign(
    new Error("Expected a complete unified diff for the selected file"),
    { code: "patch_strategy_arguments", retryable: true },
  );
}

function span(start: string, count = "1") {
  const length = Number(count);
  if (
    !Number.isSafeInteger(length) ||
    !Number.isSafeInteger(Number(start)) ||
    (Number(start) === 0 && length !== 0)
  )
    invalid();
  return length;
}

// Bun intentionally accepts partial patches and trailing prose. Check framing
// to EOF, but leave all source matching and hunk relocation to Bun.
function validateEnvelope(
  text: string,
  target: string,
  absoluteTarget?: string,
) {
  if (text.includes("\0")) invalid();
  let offset = 0;
  function next() {
    if (offset >= text.length) return undefined;
    const lf = text.indexOf("\n", offset);
    const end = lf === -1 ? text.length : lf;
    const line = text.slice(
      offset,
      lf !== -1 && text[end - 1] === "\r" ? end - 1 : end,
    );
    offset = end + 1;
    return line;
  }
  let line = next();
  if (line?.startsWith("--- ")) {
    const old = line.slice(4);
    const plus = next();
    if (!plus?.startsWith("+++ ")) invalid();
    const updated = plus.slice(4);
    const plain = old === updated && (old === target || old === absoluteTarget);
    const git = old === "a/" + target && updated === "b/" + target;
    if (
      (!plain && !git) ||
      old === "/dev/null" ||
      /(^|[\\/])\.\.([\\/]|$)/.test(old)
    )
      invalid();
    line = next();
  }
  let hunks = 0;
  let ended = false;
  while (line !== undefined) {
    const header = hunkHeader.exec(line);
    if (!header || ended) invalid();
    let before = span(header[1]!, header[2]);
    let after = span(header[3]!, header[4]);
    let changed = false;
    while (before || after) {
      const body = next();
      const prefix = body?.[0];
      if (prefix !== " " && prefix !== "-" && prefix !== "+") invalid();
      if (prefix !== "+" && --before < 0) invalid();
      if (prefix !== "-" && --after < 0) invalid();
      if (prefix !== " ") changed = true;
      if (text[offset] === "\\") {
        if (
          next() !== noNewline ||
          (prefix !== "+" && before) ||
          (prefix !== "-" && after)
        )
          invalid();
        ended = true;
      }
    }
    if (!changed) invalid();
    hunks++;
    line = next();
  }
  if (!hunks) invalid();
  return hunks;
}

// Do not attach the native exception: its message and stack can quote source.
function nativeFault(): never {
  throw Object.assign(new Error("Native unified diff preparation failed"), {
    code: "patch_worker_error",
  });
}

export function prepareUnifiedDiff(
  source: string,
  target: string,
  unifiedDiff: string,
  absoluteTarget?: string,
): PreparedStrategyPatch {
  if (!supportsUnifiedDiff())
    throw Object.assign(new Error("Native unified diffs are unavailable"), {
      code: "patch_strategy_unavailable",
      retryable: true,
    });
  const count = validateEnvelope(unifiedDiff, target, absoluteTarget);
  let patches;
  try {
    patches = Bun.diff.parsePatch(unifiedDiff);
  } catch (error) {
    if (error instanceof SyntaxError) invalid();
    nativeFault();
  }
  const patch = patches[0];
  if (patches.length !== 1 || !patch || patch.hunks.length !== count) invalid();
  // Keep an implicit UTF-8 signature out of the line matcher. Diffs emitted
  // by Bun itself can include the signature as explicit first-line content.
  const bom =
    source.startsWith("\uFEFF") && !/^[ -]\uFEFF/m.test(unifiedDiff)
      ? "\uFEFF"
      : "";
  let candidate;
  try {
    // Bun 1.5 accepts only zero fuzz. Its declarations omit the options bag.
    const apply: (
      source: string,
      patch: Bun.diff.FilePatch,
      options: { fuzzFactor: 0 },
    ) => string = Bun.diff.applyPatch;
    candidate = apply(source.slice(bom.length), patch, {
      fuzzFactor: 0,
    });
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ERR_PATCH_DOES_NOT_APPLY"
    )
      throw Object.assign(
        new Error("Unified diff does not match the selected source"),
        { code: "unified_diff_no_match", retryable: true },
      );
    nativeFault();
  }
  return {
    candidate: bom + candidate,
    metadata: { engine: "Bun.diff", operations: 1, strategy: "unified_diff" },
  };
}
