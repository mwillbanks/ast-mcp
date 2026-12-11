import {
  parseSource,
  type ParserLanguageId,
} from "../intelligence/parser/index.ts";
import type { NativeGrammarSet } from "../intelligence/parser/native-pack-selection.ts";
import { initializeNativePackRegistry } from "../intelligence/parser/registry.ts";
import {
  computeNative,
  type CompilerAlias,
  type NativeFile,
} from "./code-intelligence-compute.ts";
import type { ToolInput, ToolName } from "./code-intelligence.ts";
export type CpuJob =
  | { kind: "compiler-config"; source: string }
  | {
      kind: "parse";
      languageId: ParserLanguageId;
      source: string;
      maxReplyBytes?: number;
      partialOnBudget?: boolean;
    }
  | {
      kind: "compute";
      name: ToolName;
      input: ToolInput;
      files: NativeFile[];
      root: string;
      aliases: CompilerAlias[];
      scanExhaustive?: boolean;
    };
export type CpuReply =
  | { ok: true; value: unknown; bytes: number }
  | { ok: false; error: { message: string; code: string; retryable: boolean } };
const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<CpuJob>) => Promise<void>;
  postMessage(reply: CpuReply): void;
};
type NativeCpuJob = CpuJob & { packs?: NativeGrammarSet };
let grammarIdentity: string | undefined;

type ParseJob = Extract<CpuJob, { kind: "parse" }>;

// A single exact file must degrade to partial facts instead of losing the
// whole reply: first drop the node/reference arrays the compute jobs never
// read, then halve the node cap (which marks facts partial) until it fits.
function parseWithinBudget(data: ParseJob) {
  const maxBytes = data.maxReplyBytes ?? 16 * 1024 * 1024;
  let maxNodes = 100_000;
  let value = parseSource({
    languageId: data.languageId,
    source: data.source,
    maxNodes,
  });
  let bytes = Buffer.byteLength(JSON.stringify(value));
  if (bytes <= maxBytes || !data.partialOnBudget) return { bytes, value };
  value = { ...value, nodes: [], references: [] };
  bytes = Buffer.byteLength(JSON.stringify(value));
  while (bytes > maxBytes && maxNodes > 1_000) {
    maxNodes = Math.max(1_000, Math.floor(maxNodes / 2));
    const reparsed = parseSource({
      languageId: data.languageId,
      source: data.source,
      maxNodes,
    });
    value = { ...reparsed, nodes: [], references: [] };
    bytes = Buffer.byteLength(JSON.stringify(value));
  }
  return { bytes, value };
}

async function execute(data: NativeCpuJob, reply: (value: CpuReply) => void) {
  try {
    if (data.packs && grammarIdentity === undefined) {
      await initializeNativePackRegistry(data.packs);
      grammarIdentity = data.packs.identity;
    }
    if (data.packs?.identity !== grammarIdentity)
      throw new TypeError("Native code intelligence grammar set changed");
    const parsed = data.kind === "parse" ? parseWithinBudget(data) : undefined;
    const value =
      data.kind === "compiler-config"
        ? Bun.JSONC.parse(data.source)
        : data.kind === "parse"
          ? parsed?.value
          : await computeNative(
              data.name,
              data.input,
              data.files,
              data.root,
              data.aliases,
              undefined,
              data.scanExhaustive,
            );
    const bytes = parsed?.bytes ?? Buffer.byteLength(JSON.stringify(value));
    const maxBytes =
      data.kind === "parse"
        ? (data.maxReplyBytes ?? 16 * 1024 * 1024)
        : 16 * 1024 * 1024;
    if (bytes > maxBytes)
      throw Object.assign(
        new Error(
          "Parsed data exceeds the request byte limit; narrow paths, glob, or scan_limit",
        ),
        { code: "intelligence_budget_exceeded", retryable: true },
      );
    reply({ ok: true, value, bytes });
  } catch (error) {
    const typed = error as {
      code?: string;
      message?: string;
      retryable?: boolean;
    };
    reply({
      ok: false,
      error: {
        code: typed.code ?? "worker_error",
        message: typed.message ?? "Code intelligence worker failed",
        retryable: typed.retryable ?? false,
      },
    });
  }
}

if (typeof process.send === "function") {
  process.on("message", (message) => {
    void execute(message as NativeCpuJob, (reply) => process.send?.(reply));
  });
} else {
  scope.onmessage = ({ data }) =>
    execute(data, (reply) => scope.postMessage(reply));
}
