import { join } from "node:path";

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

async function unpack(
  archive: string,
  directory: string,
  context: ReleaseContext,
) {
  await Bun.$`mkdir -p ${directory}`;
  await Bun.$`tar -xzf ${archive} -C ${directory} package/dist package/package.json`;
  const manifest = join(directory, "package/package.json");
  const data = await Bun.file(manifest).json();
  if (data.name !== packageName || data.version !== context.version)
    throw new Error("Benchmark archive identity mismatch");
  delete data.version;
  for (const platform of Object.keys(platforms)) {
    const name = packageName + "-" + platform;
    if (data.optionalDependencies?.[name] !== context.version)
      throw new Error("Benchmark platform identity mismatch");
    delete data.optionalDependencies[name];
  }
  await Bun.write(manifest, JSON.stringify(data));
  const bundle = join(directory, "package/dist/ast-mcp.js");
  await Bun.write(
    bundle,
    normalizeBundle(await Bun.file(bundle).text(), context),
  );
}

export async function equivalentLibraries(
  archive: string,
  integrity: string,
  source: ReleaseContext,
  candidate: string,
  context: ReleaseContext,
  temp: string,
) {
  const hash = new Bun.CryptoHasher("sha512");
  for await (const chunk of Bun.file(archive).stream()) hash.update(chunk);
  if ("sha512-" + hash.digest("base64") !== integrity)
    throw new Error("Qualified archive integrity mismatch");
  const before = join(temp, "before"),
    after = join(temp, "after");
  await unpack(archive, before, source);
  await unpack(candidate, after, context);
  if (
    (
      await Bun.$`diff -qr -x ast-mcp.js.map ${before} ${after}`
        .quiet()
        .nothrow()
    ).exitCode
  )
    return false;
  return true;
}
