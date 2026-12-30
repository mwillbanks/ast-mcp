import { parentPort } from "node:worker_threads";

import type { PatchStrategyName } from "../../config/patch-strategies";
import type { NativeGrammarSet } from "../../intelligence/parser/native-pack-selection.ts";
import {
  defaultLanguageRegistry,
  type DynamicGrammarManifest,
  initializeNativePackRegistry,
} from "../../intelligence/parser/registry.ts";
import { failureChain } from "../../runtime/failure-origin.ts";
import type { WorkerInput } from "../strategy.ts";
import {
  inlineAiderBlockStrategy,
  inlineAstStrategy,
  inlineUnifiedDiffStrategy,
} from "./inline.ts";

const adapters = {
  ast: inlineAstStrategy,
  aider_block: inlineAiderBlockStrategy,
  unified_diff: inlineUnifiedDiffStrategy,
} satisfies Record<PatchStrategyName, typeof inlineAstStrategy>;

// Keep bounded diagnostic locations on private IPC only. Do not clone arbitrary causes.
function workerTrace(error: unknown) {
  let cause: unknown;
  for (const { value } of failureChain(error).reverse()) {
    try {
      const { stack, name } = value;
      cause = {
        cause,
        name: typeof name === "string" ? name.slice(0, 64) : undefined,
        stack: typeof stack === "string" ? stack.slice(0, 32768) : undefined,
      };
    } catch {
      // Diagnostics must not obscure the worker failure.
    }
  }
  return cause as { cause?: unknown; stack?: string } | undefined;
}

async function prepare(request: {
  context: WorkerInput;
  manifest?: DynamicGrammarManifest;
  packs?: NativeGrammarSet;
  strategy: PatchStrategyName;
}) {
  const reply = (value: unknown) =>
    parentPort
      ? parentPort.postMessage(value)
      : process.send?.(
          value as Parameters<NonNullable<typeof process.send>>[0],
        );
  try {
    if (request.packs) {
      await initializeNativePackRegistry(request.packs, request.manifest);
    } else if (request.strategy === "ast" && request.manifest) {
      await defaultLanguageRegistry.loadDynamicManifest(request.manifest);
      defaultLanguageRegistry.registerDynamicGrammars();
    }
    const adapter = adapters[request.strategy];
    const patch = await adapter.prepare({
      ...request.context,
      astRules: request.context.astRules ?? [],
      aiderBlocks: request.context.aiderBlocks ?? [],
    });
    reply({ ok: true, patch });
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    const trace = workerTrace(cause);
    const fields = cause as {
      code?: unknown;
      details?: unknown;
      retryable?: unknown;
      suggestedNextCall?: unknown;
    } | null;
    reply({
      error: {
        code: fields?.code,
        details: fields?.details,
        message: error.message,
        name: error.name,
        cause: trace?.cause,
        stack: trace?.stack,
        retryable: fields?.retryable,
        suggestedNextCall: fields?.suggestedNextCall,
      },
      ok: false,
    });
  } finally {
    parentPort?.close();
  }
}

if (parentPort) parentPort.once("message", prepare);
else if (typeof process.send === "function") process.once("message", prepare);
