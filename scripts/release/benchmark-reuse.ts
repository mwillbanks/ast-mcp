import { isDeepStrictEqual } from "node:util";

import platforms from "../../bin/npm-platforms.json";
import type { ReleaseContext } from "./context.ts";
import { packageName } from "./npm-publication.ts";
import {
  verifyReleaseBenchmarks,
  type ReleaseIdentity,
} from "./release-benchmarks.ts";

export function qualifiedReport(
  bytes: Uint8Array,
  digest: string,
  source: ReleaseIdentity,
  baseline: ReleaseIdentity,
  target: ReleaseIdentity,
) {
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== digest)
    throw new Error("Benchmark evidence digest mismatch");
  const input = JSON.parse(new TextDecoder().decode(bytes));
  const report = verifyReleaseBenchmarks(input, source);
  if (
    report.runner.bun !== Bun.version ||
    report.previousRelease?.tag !== baseline.tag ||
    report.previousRelease.sha !== baseline.sha
  )
    return;
  return {
    ...report,
    release: target,
    measuredRelease: input.measuredRelease ?? source,
  };
}

function normalizeBundle(text: string, context: ReleaseContext) {
  return text
    .replaceAll(JSON.stringify(context.version), '"<version>"')
    .replaceAll(JSON.stringify(context.sourceSha), '"<commit>"')
    .replace(/\/\/# debugId=[0-9A-F]{32}\n?$/u, "");
}

async function runtimeFiles(archive: string, context: ReleaseContext) {
  // Bun.Archive.files omits links. Reject non-regular runtime members
  // before comparing file contents without extracting to the runner.
  const listing =
    await Bun.$`tar -tvzf ${archive} package/dist package/package.json`
      .quiet()
      .text();
  if (/^[^d\n-]/mu.test(listing))
    throw new Error("Unexpected benchmark archive member type");
  const files = await new Bun.Archive(await Bun.file(archive).bytes()).files([
    "package/dist/**",
    "package/package.json",
  ]);
  const manifest = files.get("package/package.json");
  const bundle = files.get("package/dist/ast-mcp.js");
  if (!manifest || !bundle) throw new Error("Incomplete benchmark archive");
  const data = JSON.parse(await manifest.text());
  if (data.name !== packageName || data.version !== context.version)
    throw new Error("Benchmark archive identity mismatch");
  delete data.version;
  for (const platform of Object.keys(platforms)) {
    const name = packageName + "-" + platform;
    if (data.optionalDependencies?.[name] !== context.version)
      throw new Error("Benchmark platform identity mismatch");
    delete data.optionalDependencies[name];
  }
  files.delete("package/package.json");
  files.delete("package/dist/ast-mcp.js");
  files.delete("package/dist/ast-mcp.js.map");
  const assets = new Map<string, string>();
  for (const [name, file] of files)
    assets.set(
      name,
      new Bun.CryptoHasher("sha256").update(await file.bytes()).digest("hex"),
    );
  return { data, assets, code: normalizeBundle(await bundle.text(), context) };
}

export async function equivalentLibraries(
  archive: string,
  integrity: string,
  source: ReleaseContext,
  candidate: string,
  context: ReleaseContext,
) {
  const hash = new Bun.CryptoHasher("sha512");
  for await (const chunk of Bun.file(archive).stream()) hash.update(chunk);
  if ("sha512-" + hash.digest("base64") !== integrity)
    throw new Error("Qualified archive integrity mismatch");
  return isDeepStrictEqual(
    await runtimeFiles(archive, source),
    await runtimeFiles(candidate, context),
  );
}
