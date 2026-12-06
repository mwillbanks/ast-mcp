import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

import { type Lang, registerDynamicLanguage } from "@ast-grep/napi";

import { INTELLIGENCE_SCHEMA_VERSION } from "../contracts/common.ts";
import {
  type LanguageCapability,
  LanguageCapabilitySchema,
} from "../contracts/language.ts";
import { sha256 } from "./coordinates.ts";
import {
  LANGUAGE_CAPABILITY_CATALOG,
  type LanguageCatalogEntry,
  pinnedGrammarRegistration,
} from "./language-catalog.ts";
import type { NativeGrammarSet } from "./native-pack-selection.ts";
import type { ParserLanguageId } from "./types.ts";

export const DEFAULT_EXTRACTOR_VERSION = "ast-mcp.ts-js.v1";

export interface DynamicGrammarAsset {
  expandoChar?: string;
  languageSymbol?: string;
  libraryPath: string;
  metaVarChar?: string;
  sha256: string;
}

export interface GrammarDescriptor {
  astGrepLanguage: Lang | string;
  dynamicAsset: DynamicGrammarAsset | null;
  extensions: readonly string[];
  grammarFingerprint: string;
  grammarVersion: string;
  languageId: ParserLanguageId;
}

export interface DynamicGrammarManifestEntry {
  descriptor: GrammarDescriptor;
  implementation: LanguageImplementation;
}

export interface DynamicGrammarManifest {
  entries: readonly DynamicGrammarManifestEntry[];
  fingerprint: string;
  schemaVersion: "ast-mcp.dynamic-grammars.v1";
}

export interface LanguageImplementation {
  callResolution: boolean;
  embeddedLanguages: boolean;
  exportResolution: boolean;
  importResolution: boolean;
  inheritanceResolution: boolean;
  match: boolean;
  parse: boolean;
  rewrite: boolean;
  structuralRead: boolean;
  symbolExtraction: boolean;
}

const fingerprint = (value: unknown): string => sha256(JSON.stringify(value));

export function snapshotDynamicGrammarManifest(
  manifest: DynamicGrammarManifest,
): DynamicGrammarManifest {
  let cloned: DynamicGrammarManifest;
  try {
    cloned = structuredClone(manifest);
  } catch {
    throw new TypeError("Dynamic grammar manifest must be cloneable");
  }
  if (cloned.schemaVersion !== "ast-mcp.dynamic-grammars.v1") {
    throw new TypeError("Unsupported dynamic grammar manifest version");
  }
  if (!Array.isArray(cloned.entries)) {
    throw new TypeError("Dynamic grammar manifest entries must be an array");
  }
  if (!/^[a-f0-9]{64}$/.test(cloned.fingerprint)) {
    throw new TypeError("Dynamic grammar manifest fingerprint is invalid");
  }
  if (fingerprint(cloned.entries) !== cloned.fingerprint) {
    throw new TypeError("Dynamic grammar manifest fingerprint mismatch");
  }
  const entries = cloned.entries.map((entry) => {
    if (!entry.descriptor.dynamicAsset) {
      throw new TypeError("Dynamic grammar manifest entry requires an asset");
    }
    return Object.freeze({
      descriptor: Object.freeze({
        ...entry.descriptor,
        dynamicAsset: Object.freeze({ ...entry.descriptor.dynamicAsset }),
        extensions: Object.freeze([...entry.descriptor.extensions]),
      }),
      implementation: Object.freeze({ ...entry.implementation }),
    });
  });
  return Object.freeze({
    entries: Object.freeze(entries),
    fingerprint: cloned.fingerprint,
    schemaVersion: cloned.schemaVersion,
  });
}

function catalogGrammar(entry: LanguageCatalogEntry): GrammarDescriptor {
  return {
    astGrepLanguage: entry.astGrepLanguage,
    dynamicAsset: null,
    extensions: entry.extensions,
    grammarFingerprint: fingerprint({
      astGrepLanguage: entry.astGrepLanguage,
      extensions: [...entry.extensions],
      grammarVersion: entry.grammarVersion,
      languageId: entry.languageId,
    }),
    grammarVersion: entry.grammarVersion,
    languageId: entry.languageId,
  };
}

const CATALOG_GRAMMARS = LANGUAGE_CAPABILITY_CATALOG.map(catalogGrammar);
const registeredGrammarFingerprints = new WeakMap<
  typeof registerDynamicLanguage,
  string
>();

const implementationFor = (
  entry: LanguageCatalogEntry,
): LanguageImplementation => ({
  callResolution: false,
  embeddedLanguages: false,
  exportResolution: false,
  importResolution: false,
  inheritanceResolution: false,
  match: entry.structuralOperations.match,
  parse: entry.structuralOperations.parse,
  rewrite: entry.structuralOperations.rewrite,
  structuralRead: entry.structuralOperations.structuralRead,
  symbolExtraction: entry.analysis.symbolExtraction,
});

const unsupported = (limitation: string) => ({
  implementationFingerprint: null,
  limitations: [limitation],
  provider: "none" as const,
  status: "unsupported" as const,
});

const supported = (
  provider: "ast-grep" | "custom",
  implementationFingerprint: string,
) => ({
  implementationFingerprint,
  limitations: [],
  provider,
  status: "supported" as const,
});

export class LanguageRegistry {
  readonly #dynamicRegistrar: typeof registerDynamicLanguage;
  readonly #packagedLanguages?: readonly ParserLanguageId[];
  readonly #grammars = new Map<ParserLanguageId, GrammarDescriptor>(
    CATALOG_GRAMMARS.map((grammar) => [grammar.languageId, grammar]),
  );
  readonly #implementations: Map<ParserLanguageId, LanguageImplementation>;
  #dynamicRegistered = false;

  constructor(
    dynamicRegistrar: typeof registerDynamicLanguage = registerDynamicLanguage,
    packagedLanguages?: readonly ParserLanguageId[],
    private readonly nativeGrammarSet?: NativeGrammarSet,
  ) {
    this.#dynamicRegistrar = dynamicRegistrar;
    this.#packagedLanguages = packagedLanguages?.slice();
    if (nativeGrammarSet) {
      for (const grammar of CATALOG_GRAMMARS) {
        const pack = nativeGrammarSet.assets[grammar.languageId];
        if (!pack) continue;
        this.#grammars.set(grammar.languageId, {
          ...grammar,
          grammarFingerprint: fingerprint([
            grammar.grammarFingerprint,
            pack.sha256,
            pack.version,
          ]),
          grammarVersion: `@ast-grep/lang-${grammar.languageId}@${pack.version}`,
        });
      }
    }
    this.#implementations = new Map(
      LANGUAGE_CAPABILITY_CATALOG.map((entry) => [
        entry.languageId,
        this.#packagedLanguages !== undefined &&
        entry.packaged &&
        !this.#packagedLanguages.includes(entry.languageId)
          ? {
              ...implementationFor(entry),
              match: false,
              parse: false,
              rewrite: false,
              structuralRead: false,
              symbolExtraction: false,
            }
          : implementationFor(entry),
      ]),
    );
  }

  parserAvailable(languageId: ParserLanguageId): boolean {
    return this.#implementations.get(languageId)?.parse ?? false;
  }

  parserPackOmitted(languageId: string): boolean {
    const implementation = this.#implementations.get(
      languageId as ParserLanguageId,
    );
    return (
      this.#packagedLanguages !== undefined && implementation?.parse === false
    );
  }

  get(languageId: ParserLanguageId): GrammarDescriptor {
    const grammar = this.#grammars.get(languageId);
    if (!grammar)
      throw new TypeError(`Unsupported parser language: ${languageId}`);
    return grammar;
  }

  list(): GrammarDescriptor[] {
    return [...this.#grammars.values()].sort((left, right) =>
      left.languageId.localeCompare(right.languageId),
    );
  }

  capabilities(languageId: ParserLanguageId): LanguageCapability {
    const grammar = this.get(languageId);
    const implementation = this.#implementations.get(languageId);
    if (!implementation) throw new TypeError("Missing language implementation");
    const extractionFingerprint = fingerprint({
      extractor: DEFAULT_EXTRACTOR_VERSION,
      languageId,
    });
    const structuralClaim = (available: boolean) =>
      available
        ? supported("ast-grep", grammar.grammarFingerprint)
        : unsupported(
            "The selected language profile does not load this parser",
          );
    const extractionClaim = implementation.symbolExtraction
      ? supported("custom", extractionFingerprint)
      : unsupported("This adapter does not extract code symbols");
    return this.assertHonest(languageId, {
      callResolution: unsupported(
        "Call resolution requires an environment-specific resolver",
      ),
      embeddedLanguageIds: [],
      embeddedLanguages: unsupported(
        "No embedded-language extractor is registered",
      ),
      exportResolution: unsupported(
        "Export resolution requires an environment-specific resolver",
      ),
      extensions: [...grammar.extensions],
      importResolution: unsupported(
        "Import resolution requires an environment-specific resolver",
      ),
      inheritanceResolution: unsupported(
        "Inheritance resolution requires an environment-specific resolver",
      ),
      languageId,
      match: structuralClaim(implementation.match),
      parse: structuralClaim(implementation.parse),
      rewrite: structuralClaim(implementation.rewrite),
      schemaVersion: INTELLIGENCE_SCHEMA_VERSION,
      structuralRead: structuralClaim(implementation.structuralRead),
      structuredParser: { mode: "none" },
      symbolExtraction: extractionClaim,
    });
  }

  assertHonest(
    languageId: ParserLanguageId,
    claim: LanguageCapability,
  ): LanguageCapability {
    const parsed = LanguageCapabilitySchema.parse(claim);
    const implementation = this.#implementations.get(languageId);
    if (!implementation) throw new TypeError("Missing language implementation");
    const checks: Array<
      [keyof LanguageImplementation, keyof LanguageCapability]
    > = [
      ["parse", "parse"],
      ["structuralRead", "structuralRead"],
      ["match", "match"],
      ["rewrite", "rewrite"],
      ["symbolExtraction", "symbolExtraction"],
      ["importResolution", "importResolution"],
      ["exportResolution", "exportResolution"],
      ["callResolution", "callResolution"],
      ["inheritanceResolution", "inheritanceResolution"],
      ["embeddedLanguages", "embeddedLanguages"],
    ];
    for (const [implementationKey, claimKey] of checks) {
      const advertised = parsed[claimKey] as LanguageCapability["parse"];
      if (
        !implementation[implementationKey] &&
        advertised.status !== "unsupported"
      ) {
        throw new TypeError(
          `Capability ${String(claimKey)} has no registered implementation`,
        );
      }
      if (
        implementation[implementationKey] &&
        advertised.status === "unsupported"
      ) {
        throw new TypeError(
          `Capability ${String(claimKey)} hides a registered implementation`,
        );
      }
    }
    return parsed;
  }

  async addDynamic(
    descriptor: Omit<GrammarDescriptor, "grammarFingerprint"> & {
      grammarFingerprint?: string;
    },
    implementation: LanguageImplementation,
  ): Promise<void> {
    if (this.#dynamicRegistered) {
      throw new TypeError("Dynamic grammars must be configured before parsing");
    }
    if (this.#grammars.has(descriptor.languageId)) {
      throw new TypeError(
        `Parser language is already registered: ${descriptor.languageId}`,
      );
    }
    descriptor = structuredClone(descriptor);
    implementation = structuredClone(implementation);
    if (!descriptor.dynamicAsset) {
      throw new TypeError("Dynamic grammars require a native library asset");
    }
    await validateGrammarAsset(descriptor.dynamicAsset);
    // Validation yields; parsing or another registration may have won meanwhile.
    if (this.#dynamicRegistered)
      throw new TypeError("Dynamic grammars must be configured before parsing");
    if (this.#grammars.has(descriptor.languageId))
      throw new TypeError(
        `Parser language is already registered: ${descriptor.languageId}`,
      );
    const dynamicAsset = {
      expandoChar: descriptor.dynamicAsset.expandoChar ?? null,
      languageSymbol: descriptor.dynamicAsset.languageSymbol ?? null,
      libraryPath: resolve(descriptor.dynamicAsset.libraryPath),
      metaVarChar: descriptor.dynamicAsset.metaVarChar ?? null,
      sha256: descriptor.dynamicAsset.sha256,
    };
    const computed = fingerprint({
      astGrepLanguage: descriptor.astGrepLanguage,
      dynamicAsset,
      extensions: [...descriptor.extensions],
      grammarVersion: descriptor.grammarVersion,
      languageId: descriptor.languageId,
    });
    if (
      descriptor.grammarFingerprint &&
      descriptor.grammarFingerprint !== computed
    ) {
      throw new TypeError(
        "Dynamic grammar fingerprint does not match its asset",
      );
    }
    if (registeredGrammarFingerprints.has(this.#dynamicRegistrar))
      throw new TypeError("Dynamic grammars must be configured before parsing");
    this.#grammars.set(
      descriptor.languageId,
      Object.freeze({
        ...descriptor,
        dynamicAsset: Object.freeze({
          ...descriptor.dynamicAsset,
          libraryPath: dynamicAsset.libraryPath,
        }),
        extensions: Object.freeze(descriptor.extensions),
        grammarFingerprint: computed,
      }),
    );
    this.#implementations.set(descriptor.languageId, implementation);
  }

  dynamicManifest(): DynamicGrammarManifest {
    const entries = [...this.#grammars.values()]
      .filter((grammar) => grammar.dynamicAsset !== null)
      .sort((left, right) => left.languageId.localeCompare(right.languageId))
      .map((grammar) => {
        const implementation = this.#implementations.get(grammar.languageId);
        if (!implementation)
          throw new TypeError("Missing language implementation");
        const dynamicAsset = grammar.dynamicAsset;
        if (!dynamicAsset) throw new TypeError("Missing dynamic grammar asset");
        const descriptor = Object.freeze({
          ...grammar,
          dynamicAsset: Object.freeze({ ...dynamicAsset }),
          extensions: Object.freeze([...grammar.extensions]),
        });
        return Object.freeze({
          descriptor,
          implementation: Object.freeze({ ...implementation }),
        });
      });
    const immutableEntries = Object.freeze(entries);
    return snapshotDynamicGrammarManifest({
      entries: immutableEntries,
      fingerprint: fingerprint(immutableEntries),
      schemaVersion: "ast-mcp.dynamic-grammars.v1",
    });
  }

  async loadDynamicManifest(manifest: DynamicGrammarManifest): Promise<void> {
    const snapshot = snapshotDynamicGrammarManifest(manifest);
    for (const entry of snapshot.entries) {
      await this.addDynamic(entry.descriptor, entry.implementation);
    }
  }

  registerDynamicGrammars(): void {
    if (this.#dynamicRegistered) return;
    const registrations: Record<
      string,
      {
        libraryPath: string;
        extensions: string[];
        languageSymbol?: string;
        metaVarChar?: string;
        expandoChar?: string;
      }
    > = {};
    for (const entry of LANGUAGE_CAPABILITY_CATALOG) {
      if (!entry.packaged || !this.parserAvailable(entry.languageId)) continue;
      const language = entry.languageId;
      const pack = this.nativeGrammarSet?.assets[language];
      if (pack) {
        registrations[language] = {
          expandoChar: pack.expandoChar,
          extensions: entry.extensions.map((extension) => extension.slice(1)),
          languageSymbol: pack.languageSymbol,
          libraryPath: pack.libraryPath,
        };
      } else {
        registrations[language] = pinnedGrammarRegistration(language);
      }
    }
    for (const grammar of this.#grammars.values()) {
      if (!grammar.dynamicAsset) continue;
      registrations[grammar.astGrepLanguage] = {
        extensions: [...grammar.extensions],
        libraryPath: resolve(grammar.dynamicAsset.libraryPath),
        ...(grammar.dynamicAsset.languageSymbol
          ? { languageSymbol: grammar.dynamicAsset.languageSymbol }
          : {}),
        ...(grammar.dynamicAsset.metaVarChar
          ? { metaVarChar: grammar.dynamicAsset.metaVarChar }
          : {}),
        ...(grammar.dynamicAsset.expandoChar
          ? { expandoChar: grammar.dynamicAsset.expandoChar }
          : {}),
      };
    }
    // The native registry accepts exactly one complete registration per process.
    const dynamicAssets = new Map<string, DynamicGrammarAsset>();
    for (const grammar of this.#grammars.values()) {
      if (grammar.dynamicAsset) {
        dynamicAssets.set(grammar.astGrepLanguage, grammar.dynamicAsset);
      }
    }
    const registrationFingerprint = fingerprint(
      Object.entries(registrations)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([language, registration]) => [
          language,
          registration,
          dynamicAssets.get(language)?.sha256,
        ]),
    );
    const registeredFingerprint = registeredGrammarFingerprints.get(
      this.#dynamicRegistrar,
    );
    if (registeredFingerprint === undefined) {
      if (dynamicAssets.size === 0) {
        this.#dynamicRegistrar(registrations);
      } else {
        const staging = mkdtempSync(join(tmpdir(), "ast-mcp-grammar-"));
        const cleanup = () => {
          try {
            rmSync(staging, { force: true, recursive: true });
          } catch {
            // Some platforms keep a loaded library locked until process exit.
          }
        };
        try {
          // The loader receives only private copies of the bytes we verify.
          for (const [language, asset] of dynamicAssets) {
            const directory = mkdtempSync(join(staging, "library-"));
            const libraryPath = join(directory, basename(asset.libraryPath));
            writeFileSync(libraryPath, readVerifiedGrammarAsset(asset), {
              flag: "wx",
              mode: 0o400,
            });
            registrations[language]!.libraryPath = libraryPath;
          }
          this.#dynamicRegistrar(registrations);
        } catch (error) {
          cleanup();
          throw error;
        }
        process.once("exit", cleanup);
      }
      registeredGrammarFingerprints.set(
        this.#dynamicRegistrar,
        registrationFingerprint,
      );
    } else if (registeredFingerprint !== registrationFingerprint) {
      throw new TypeError(
        "A different grammar set is already registered in this process",
      );
    }
    this.#dynamicRegistered = true;
  }
}

export async function validateGrammarAsset(
  asset: DynamicGrammarAsset,
): Promise<void> {
  validateGrammarLibraryPath(asset.libraryPath);
  const handle = await open(
    asset.libraryPath,
    constants.O_RDONLY | constants.O_NONBLOCK,
  );
  try {
    if (!(await handle.stat()).isFile()) {
      throw new TypeError("Dynamic grammar asset is not a file");
    }
    verifyGrammarBytes(await handle.readFile(), asset.sha256);
  } finally {
    await handle.close();
  }
}

function validateGrammarLibraryPath(libraryPath: string): void {
  if (!isAbsolute(libraryPath)) {
    throw new TypeError("Dynamic grammar library path must be absolute");
  }
  if (!/\.(?:dylib|dll|node|so)$/i.test(libraryPath)) {
    throw new TypeError(
      "Dynamic grammar asset must use a native library filename",
    );
  }
}

function readVerifiedGrammarAsset(asset: DynamicGrammarAsset): Buffer {
  validateGrammarLibraryPath(asset.libraryPath);
  const descriptor = openSync(
    asset.libraryPath,
    constants.O_RDONLY | constants.O_NONBLOCK,
  );
  let bytes: Buffer;
  try {
    if (!fstatSync(descriptor).isFile()) {
      throw new TypeError("Dynamic grammar asset is not a file");
    }
    bytes = readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  verifyGrammarBytes(bytes, asset.sha256);
  return bytes;
}

function verifyGrammarBytes(bytes: Buffer, expectedSha256: string): void {
  const header = bytes.subarray(0, 4);
  const magic = header.length === 4 ? header.readUInt32BE(0) : 0;
  const recognized =
    magic === 0x7f454c46 ||
    (header.length === 4 && header[0] === 0x4d && header[1] === 0x5a) ||
    magic === 0xcafebabe ||
    magic === 0xbebafeca ||
    magic === 0xcffaedfe ||
    magic === 0xcefaedfe ||
    magic === 0xfeedfacf ||
    magic === 0xfeedface;
  if (!recognized) {
    throw new TypeError(
      "Dynamic grammar asset is not a recognized native library",
    );
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== expectedSha256) {
    throw new TypeError("Dynamic grammar asset fingerprint mismatch");
  }
}

export let defaultLanguageRegistry = new LanguageRegistry();

/** Only the IPC child can replace its local default registry before processing. */
export async function initializeNativePackRegistry(
  packs: NativeGrammarSet,
  manifest?: DynamicGrammarManifest,
): Promise<LanguageRegistry> {
  if (typeof process.send !== "function")
    throw new TypeError(
      "Native pack registration requires an isolated process",
    );
  const { verifyNativePackAsset } =
    await import("../../language-packs/index.ts");
  for (const [language, asset] of Object.entries(packs.assets)) {
    if (!verifyNativePackAsset(language, asset))
      throw new TypeError(`Native pack verification failed for ${language}`);
  }
  const registry = new LanguageRegistry(undefined, undefined, packs);
  if (manifest) await registry.loadDynamicManifest(manifest);
  registry.registerDynamicGrammars();
  defaultLanguageRegistry = registry;
  return registry;
}
