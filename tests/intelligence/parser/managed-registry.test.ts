import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { pinnedGrammarRegistration } from "../../../src/intelligence/parser/language-catalog.ts";
import {
  initializeNativePackRegistry,
  LanguageRegistry,
} from "../../../src/intelligence/parser/registry.ts";
import { nativePackDescriptor } from "../../../src/language-packs/catalog.ts";

test("registers the configured native pack exactly once and versions its syntax facts", () => {
  const registrar = mock(() => {});
  const descriptor = nativePackDescriptor("go", "linux", "x64")!;
  const libraryPath = path.resolve("managed-packs", descriptor.filename);
  const pack = { ...descriptor, libraryPath };
  const bundled = new LanguageRegistry(registrar, ["go"]);
  const managed = new LanguageRegistry(registrar, ["go"], {
    assets: { go: pack },
    identity: "managed-go",
  });

  expect(managed.get("go").grammarVersion).toBe(
    "@ast-grep/lang-go@" + pack.version,
  );
  expect(managed.get("go").grammarFingerprint).not.toBe(
    bundled.get("go").grammarFingerprint,
  );
  expect(managed.get("python")).toEqual(bundled.get("python"));
  managed.registerDynamicGrammars();
  managed.registerDynamicGrammars();
  expect(registrar).toHaveBeenCalledTimes(1);
  expect(registrar).toHaveBeenCalledWith({
    go: {
      libraryPath,
      languageSymbol: descriptor.languageSymbol,
      expandoChar: descriptor.expandoChar,
      extensions: ["go"],
    },
  });
  expect(() => bundled.registerDynamicGrammars()).toThrow(
    "different grammar set is already registered",
  );
  expect(pinnedGrammarRegistration("go").libraryPath).not.toBe(libraryPath);
});

test("loads a private copy of the verified dynamic grammar", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ast-mcp-test-grammar-"));
  const libraryPath = path.join(directory, "custom.so");
  const bytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0]);
  const registrar = mock((entries: Record<string, { libraryPath: string }>) => {
    const library = entries.Custom!;
    expect(library.libraryPath).not.toBe(libraryPath);
    expect(readFileSync(library.libraryPath)).toEqual(bytes);
  });
  const description = {
    astGrepLanguage: "Custom",
    dynamicAsset: {
      libraryPath,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
    extensions: [".custom"],
    grammarVersion: "test",
    languageId: "custom",
  };
  try {
    writeFileSync(libraryPath, bytes);
    const registry = new LanguageRegistry(registrar, []);
    await registry.addDynamic(description, {
      callResolution: false,
      embeddedLanguages: false,
      exportResolution: false,
      importResolution: false,
      inheritanceResolution: false,
      match: true,
      parse: true,
      rewrite: true,
      structuralRead: true,
      symbolExtraction: false,
    });
    const registered = registry.get("custom");
    expect(Object.isFrozen(registered)).toBe(true);
    expect(Object.isFrozen(registered.dynamicAsset)).toBe(true);
    expect(Object.isFrozen(registered.extensions)).toBe(true);
    writeFileSync(libraryPath, Buffer.concat([bytes, Buffer.from([1])]));
    expect(() => registry.registerDynamicGrammars()).toThrow(
      "Dynamic grammar asset fingerprint mismatch",
    );
    expect(registrar).not.toHaveBeenCalled();
    writeFileSync(libraryPath, bytes);
    registry.registerDynamicGrammars();
    expect(registrar).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("rejects registry replacement outside a native child and refuses unverified pack input", async () => {
  const previousSend = Object.getOwnPropertyDescriptor(process, "send");
  const descriptor = nativePackDescriptor("go", "linux", "x64")!;
  const packs = {
    assets: { go: { ...descriptor, libraryPath: "relative/go.so" } },
    identity: "invalid-pack",
  };
  try {
    Object.defineProperty(process, "send", {
      value: undefined,
      configurable: true,
    });
    await expect(initializeNativePackRegistry(packs)).rejects.toThrow(
      "requires an isolated process",
    );
    Object.defineProperty(process, "send", {
      value: () => true,
      configurable: true,
    });
    await expect(initializeNativePackRegistry(packs)).rejects.toThrow(
      "verification failed for go",
    );
  } finally {
    if (previousSend) Object.defineProperty(process, "send", previousSend);
    else Reflect.deleteProperty(process, "send");
  }
});
