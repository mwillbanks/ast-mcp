import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { nativePackDescriptor } from "../../src/language-packs/catalog.ts";

/**
 * The language-pack catalog is a pure function of bun.lock plus the
 * installed @ast-grep/lang-* packages: bump a grammar dependency, rerun
 * with --write, and the pins (version, tarball integrity, per-target
 * parser digests) follow the lockfile instead of drifting from it.
 * Check mode (default) fails when the committed catalog differs.
 */
const root = join(import.meta.dir, "../..");
const catalogPath = join(root, "src/language-packs/catalog.ts");
const targets = {
  "darwin-arm64": "macOS-ARM64",
  "darwin-x64": "macOS-X64",
  "linux-arm64": "Linux-ARM64",
  "linux-x64": "Linux-X64",
  "win32-x64": "Windows-X64",
} as const;
const languages = ["python", "go", "sql"] as const;

type LockEntry = [
  string,
  unknown,
  { dependencies?: Record<string, string> },
  string?,
];

const lockfile = Bun.JSONC.parse(
  readFileSync(join(root, "bun.lock"), "utf8"),
) as { packages: Record<string, LockEntry> };

function lockedPackage(name: string): { integrity: string; version: string } {
  const entry = lockfile.packages[name];
  if (!entry) throw new Error("bun.lock has no entry for " + name);
  const integrity = entry[3];
  if (!integrity?.startsWith("sha512-"))
    throw new Error("bun.lock entry for " + name + " has no sha512 integrity");
  return { integrity: integrity.slice(7), version: entry[0].split("@").pop()! };
}

function assetDigest(language: string, prebuild: string): string {
  const path = join(
    root,
    "node_modules/@ast-grep/lang-" +
      language +
      "/prebuilds/prebuild-" +
      prebuild +
      "/parser.so",
  );
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const setupVersion =
  lockfile.packages["@ast-grep/lang-go"]?.[2].dependencies?.[
    "@ast-grep/setup-lang"
  ];
if (!setupVersion)
  throw new Error("bun.lock lang-go entry lacks a setup-lang dependency");
const setup = lockedPackage("@ast-grep/setup-lang");
if (setup.version !== setupVersion)
  throw new Error(
    "bun.lock setup-lang resolves " +
      setup.version +
      ", lang-go requires " +
      setupVersion,
  );

type ManifestEntry = {
  abi: number;
  digests: Record<string, string>;
  expandoChar: string;
  integrity: string;
  version: string;
};
const manifest: Record<string, ManifestEntry> = Object.fromEntries(
  languages.map((language) => {
    const descriptor = nativePackDescriptor(language);
    if (!descriptor)
      throw new Error("No current catalog descriptor for " + language);
    const locked = lockedPackage("@ast-grep/lang-" + language);
    const installed = JSON.parse(
      readFileSync(
        join(root, "node_modules/@ast-grep/lang-" + language + "/package.json"),
        "utf8",
      ),
    ) as { version: string };
    if (installed.version !== locked.version)
      throw new Error(
        "Installed @ast-grep/lang-" +
          language +
          " is " +
          installed.version +
          ", bun.lock resolves " +
          locked.version +
          "; run bun install first",
      );
    return [
      language,
      {
        abi: descriptor.abi,
        digests: Object.fromEntries(
          Object.entries(targets).map(([target, prebuild]) => [
            target,
            assetDigest(language, prebuild),
          ]),
        ),
        expandoChar: descriptor.expandoChar,
        integrity: locked.integrity,
        version: locked.version,
      },
    ];
  }),
);

const NL = String.fromCharCode(10);
const BT = String.fromCharCode(96);
const D = String.fromCharCode(36);
const LT = String.fromCharCode(60);
const v = (name: string) => D + "{" + name + "}";
const Q = String.fromCharCode(34);
const quoted = (value: string) => Q + value + Q;

const REST = [
  "export function isPackLanguage(language: string): language is PackLanguage {",
  "  return Object.hasOwn(packVersions, language);",
  "}",
  "",
  "export function nativePackDescriptor(",
  "  language: PackLanguage,",
  "  platform = process.platform,",
  "  arch = process.arch,",
  ") {",
  "  const target = " + BT + v("platform") + "-" + v("arch") + BT + ";",
  "  if (!Object.hasOwn(prebuilds, target)) return null;",
  "  const prebuild = prebuilds[target as Target];",
  "  const entry = manifest[language];",
  "  const version = packVersions[language];",
  "  const sha256 = entry.digests[target as Target];",
  "  return {",
  "    abi: entry.abi,",
  "    expandoChar: entry.expandoChar,",
  "    filename: " + BT + v("sha256") + ".so" + BT + ",",
  "    integrity: entry.integrity,",
  "    language,",
  "    languageSymbol: " + BT + "tree_sitter_" + v("language") + BT + ",",
  "    packageName: " + BT + "@ast-grep/lang-" + v("language") + BT + ",",
  "    packagePath: " +
    BT +
    "prebuilds/prebuild-" +
    v("prebuild") +
    "/parser.so" +
    BT +
    ",",
  "    sha256,",
  "    url: " +
    BT +
    "https://registry.npmjs.org/@ast-grep/lang-" +
    v("language") +
    "/-/lang-" +
    v("language") +
    "-" +
    v("version") +
    ".tgz" +
    BT +
    ",",
  "    version,",
  "  };",
  "}",
  "",
  "export type PackDescriptor = NonNullable" + LT + "",
  "  ReturnType" + LT + "typeof nativePackDescriptor>",
  ">;",
  "",
].join(NL);

function generation(): string {
  const versions = languages
    .map(
      (language) =>
        "  " + language + ": " + quoted(manifest[language].version) + ",",
    )
    .join(NL);
  const entries = languages
    .map((language) => {
      const entry = manifest[language];
      const digests = Object.entries(entry.digests)
        .map(([target, digest]) =>
          [
            "      " + quoted(target) + ":",
            "        " + quoted(digest) + ",",
          ].join(NL),
        )
        .join(NL);
      return [
        "  " + language + ": {",
        "    abi: " + entry.abi + ",",
        "    expandoChar: " + quoted(entry.expandoChar) + ",",
        "    integrity:",
        "      " + quoted(entry.integrity) + ",",
        "    digests: {",
        digests,
        "    },",
        "  },",
      ].join(NL);
    })
    .join(NL);
  const header = [
    "// Generated by scripts/validation/check-language-pack-catalog.ts from",
    "// bun.lock and the installed @ast-grep/lang-* packages. Do not edit by",
    "// hand; run " +
      BT +
      "bun run packs:sync" +
      BT +
      " after dependency upgrades.",
    "const prebuilds = {",
    ...Object.entries(targets).map(
      ([target, prebuild]) =>
        "  " + quoted(target) + ": " + quoted(prebuild) + ",",
    ),
    "} as const;",
    "",
    "type Target = keyof typeof prebuilds;",
    "export type PackLanguage = " +
      quoted("python") +
      " | " +
      quoted("go") +
      " | " +
      quoted("sql") +
      ";",
    "export type PackVersions = Partial<Record<PackLanguage, string>>;",
    "",
    "export const packVersions = {",
    versions,
    "} as const;",
    "export const packLanguages = [" +
      quoted("python") +
      ", " +
      quoted("go") +
      ", " +
      quoted("sql") +
      "] as const;",
    "",
    "const manifest = {",
    entries,
    "} satisfies Record<",
    "  PackLanguage,",
    "  {",
    "    abi: number;",
    "    expandoChar: string;",
    "    integrity: string;",
    "    digests: Record<Target, string>;",
    "  }",
    ">;",
    "",
    "export const setupPackage = {",
    "  packageName: " + quoted("@ast-grep/setup-lang") + ",",
    "  url: " +
      quoted(
        "https://registry.npmjs.org/@ast-grep/setup-lang/-/setup-lang-" +
          setup.version +
          ".tgz",
      ) +
      ",",
    "  integrity:",
    "    " + quoted(setup.integrity) + ",",
    "};",
    "",
  ];
  return header.join(NL) + NL + REST;
}

const expected = generation();
if (process.argv.includes("--write")) {
  await Bun.write(catalogPath, expected);
} else if (readFileSync(catalogPath, "utf8") !== expected) {
  console.error(
    "src/language-packs/catalog.ts is stale relative to bun.lock and the installed @ast-grep/lang-* packages.",
  );
  console.error("Regenerate with: bun run packs:sync");
  process.exit(1);
}
